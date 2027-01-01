#!/usr/bin/perl
# A stand-in of the Anthropic Messages API, streaming, for the test of Claude Code's wait on one of
# Mend's tools (tools_wait_tests.blood): the first request is answered with one tool_use of the
# tool named in ARGV[1]; a request that carries a tool_result is answered with text quoting it, and
# that tool_result is appended to ARGV[2]. No network: loopback in a container with none.
use strict;
use warnings;
use IO::Socket::INET;

my ($port, $tool, $log) = @ARGV;
my $server = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => $port, Listen => 8, ReuseAddr => 1) or die "listen: $!";
while (my $c = $server->accept) {
    my $head = '';
    while (my $line = <$c>) {
        $head .= $line;
        last if $line eq "\r\n";
    }
    my ($len) = $head =~ /content-length:\s*(\d+)/i;
    my $body = '';
    read($c, $body, $len // 0);
    my ($path) = $head =~ /^\S+\s+(\S+)/;
    if ($path !~ m{^/v1/messages} || $path =~ /count_tokens/) {
        print $c "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 19\r\nconnection: close\r\n\r\n{\"input_tokens\":10}";
        close $c;
        next;
    }
    my ($result) = $body =~ /("type"\s*:\s*"tool_result".{0,400})/s;
    print $c "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
    my $ev = sub { my ($k, $d) = @_; print $c "event: $k\ndata: $d\n\n"; };
    $ev->('message_start', '{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}');
    if (defined $result) {
        open(my $f, '>>', $log) or die "log: $!";
        print $f "$result\n";
        close $f;
        $ev->('content_block_start', '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}');
        $ev->('content_block_delta', '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"the tool answered"}}');
        $ev->('content_block_stop', '{"type":"content_block_stop","index":0}');
        $ev->('message_delta', '{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":3}}');
    } else {
        $ev->('content_block_start', "{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_01\",\"name\":\"$tool\",\"input\":{}}}");
        $ev->('content_block_delta', '{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}');
        $ev->('content_block_stop', '{"type":"content_block_stop","index":0}');
        $ev->('message_delta', '{"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":3}}');
    }
    $ev->('message_stop', '{"type":"message_stop"}');
    close $c;
}
