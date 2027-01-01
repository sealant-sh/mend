#!/usr/bin/perl
# A stand-in of the Anthropic Messages API, streaming, on loopback. Each request's body is kept in
# ARGV[1]-N.json. The first request is answered with a Read of a file in api, the second with a
# Read of api's skill's own file through its link beside the repositories, the third with a Read of
# api/AGENTS.md (the note told it to), the fourth with text. For several_docker_tests.blood.
use strict;
use warnings;
use IO::Socket::INET;

my ($port, $log) = @ARGV;
my $n = 0;
my $server = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => $port, Listen => 8, ReuseAddr => 1) or die "listen: $!";
while (my $c = $server->accept) {
    my $head = '';
    while (my $line = <$c>) { $head .= $line; last if $line eq "\r\n"; }
    my ($len) = $head =~ /content-length:\s*(\d+)/i;
    my $body = '';
    read($c, $body, $len // 0);
    my ($path) = $head =~ /^\S+\s+(\S+)/;
    if ($path !~ m{^/v1/messages} || $path =~ /count_tokens/) {
        print $c "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 19\r\nconnection: close\r\n\r\n{\"input_tokens\":10}";
        close $c;
        next;
    }
    # Side requests (a title, a summary) carry no tools: answer them with text, and keep them apart.
    my $main = $body =~ /"tools"\s*:\s*\[\s*\{/;
    my $k = $main ? ++$n : 0;
    if (open(my $f, '>', ($main ? "$log-$k.json" : "$log-side.json"))) { print $f $body; close $f; }
    print $c "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
    my $ev = sub { my ($t, $d) = @_; print $c "event: $t\ndata: $d\n\n"; };
    $ev->('message_start', '{"type":"message_start","message":{"id":"msg_' . $k . '","type":"message","role":"assistant","model":"m","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}');
    my $read = $k == 1 ? '/workspace/repo/api/src/x.txt' : $k == 2 ? '/workspace/repo/.claude/skills/api-check/helper.txt' : $k == 3 ? '/workspace/repo/api/AGENTS.md' : '';
    if ($read ne '') {
        $ev->('content_block_start', "{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_0$k\",\"name\":\"Read\",\"input\":{}}}");
        $ev->('content_block_delta', "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"file_path\\\":\\\"$read\\\"}\"}}");
        $ev->('content_block_stop', '{"type":"content_block_stop","index":0}');
        $ev->('message_delta', '{"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":3}}');
    } else {
        $ev->('content_block_start', '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}');
        $ev->('content_block_delta', '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}');
        $ev->('content_block_stop', '{"type":"content_block_stop","index":0}');
        $ev->('message_delta', '{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":3}}');
    }
    $ev->('message_stop', '{"type":"message_stop"}');
    close $c;
}
