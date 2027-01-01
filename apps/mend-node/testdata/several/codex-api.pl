#!/usr/bin/perl
# A stand-in of OpenAI's Responses API, streaming, on loopback, for the pinned Codex. Each request's
# body is kept in ARGV[1]-N.json, and the tools it offered in ARGV[1]-tools.txt. The first request
# is answered with a shell call that reads api/AGENTS.md (the note told it to), in the form of the
# first shell tool Codex offers; the next with text.
use strict;
use warnings;
use IO::Socket::INET;
use JSON::PP;

my ($port, $log) = @ARGV;
my $n = 0;
my $json = JSON::PP->new->canonical;
my $server = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => $port, Listen => 8, ReuseAddr => 1) or die "listen: $!";
while (my $c = $server->accept) {
    my $head = '';
    while (my $line = <$c>) { $head .= $line; last if $line eq "\r\n"; }
    my ($len) = $head =~ /content-length:\s*(\d+)/i;
    my $body = '';
    if ($head =~ /transfer-encoding:\s*chunked/i) {
        while (my $size = <$c>) {
            $size =~ s/\r?\n$//;
            my $k = hex($size);
            last if $k == 0;
            my $part = '';
            read($c, $part, $k);
            $body .= $part;
            my $crlf = <$c>;
        }
    } else {
        read($c, $body, $len // 0);
    }
    my ($method, $path) = $head =~ /^(\S+)\s+(\S+)/;
    if ($path !~ m{/responses}) {
        if (open(my $f, '>>', "$log-other.txt")) { print $f "$method $path\n"; close $f; }
        my $doc = $path =~ m{/models} ? '{"object":"list","data":[],"models":[]}' : '{}';
        print $c "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: " . length($doc) . "\r\nconnection: close\r\n\r\n$doc";
        close $c;
        next;
    }
    $n++;
    if (open(my $f, '>', "$log-$n.json")) { print $f $body; close $f; }
    my $req = eval { $json->decode($body) } // {};
    my @tools = @{ $req->{tools} // [] };
    if ($n == 1 && open(my $f, '>', "$log-tools.txt")) {
        for my $t (@tools) { print $f ($t->{name} // $t->{type} // '?'), "\n"; }
        close $f;
    }
    print $c "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
    my $ev = sub { my ($d) = @_; my $t = $d->{type}; print $c "event: $t\ndata: " . $json->encode($d) . "\n\n"; };
    $ev->({ type => 'response.created', response => { id => "resp_$n" } });
    my $cmd = 'cat /workspace/repo/api/AGENTS.md; pwd; git -C /workspace/repo/api status --short --branch';
    my ($shell) = grep { my $nm = $_->{name} // ''; $nm eq 'exec_command' || $nm eq 'shell' || $nm eq 'shell_command' } @tools;
    if ($n == 1 && $shell) {
        my $props = $shell->{parameters}{properties} // {};
        my $args = exists $props->{cmd} ? { cmd => $cmd }
            : (($props->{command}{type} // '') eq 'array') ? { command => ['bash', '-lc', $cmd] }
            : { command => $cmd };
        $ev->({ type => 'response.output_item.done', output_index => 0, item => { type => 'function_call', id => 'fc_1', call_id => 'call_1', name => $shell->{name}, arguments => $json->encode($args) } });
    } else {
        $ev->({ type => 'response.output_item.done', output_index => 0, item => { type => 'message', role => 'assistant', id => "msg_$n", content => [{ type => 'output_text', text => 'done' }] } });
    }
    $ev->({ type => 'response.completed', response => { id => "resp_$n", usage => { input_tokens => 10, input_tokens_details => undef, output_tokens => 3, output_tokens_details => undef, total_tokens => 13 } } });
    close $c;
}
