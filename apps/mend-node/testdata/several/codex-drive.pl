#!/usr/bin/perl
# Drives `codex app-server` as Mend's node does (pkg/agent/codex): initialize, initialized,
# thread/start with the workspace as its cwd, then one turn/start, until turn/completed or 120 s.
# Every line each way is kept in ARGV[0]. Any request the server makes is answered yes.
use strict;
use warnings;
use IPC::Open2;
use IO::Select;

my ($log, $cwd) = @ARGV;
open(my $out, '>', $log) or die "log: $!";
$out->autoflush(1);
my $pid = open2(my $from, my $to, 'codex', 'app-server');
$to->autoflush(1);
my $send = sub { my ($l) = @_; print $to "$l\n"; print $out ">> $l\n"; };
$send->('{"id":1,"method":"initialize","params":{"clientInfo":{"name":"mend","version":"0.1.0"}}}');
my $sel = IO::Select->new($from);
my $deadline = time + 120;
my $thread;
my $buf = '';
while (time < $deadline) {
    next unless $sel->can_read(1);
    my $got = sysread($from, my $chunk, 65536);
    last unless $got;
    $buf .= $chunk;
    while ($buf =~ s/^([^\n]*)\n//) {
        my $l = $1;
        print $out "<< $l\n";
        if ($l =~ /^\{"id":1,/ || $l =~ /"id":1,"result"/) {
            $send->('{"method":"initialized"}');
            $send->('{"id":2,"method":"thread/start","params":{"cwd":"' . $cwd . '"}}');
        } elsif (!defined $thread && $l =~ /"id":2/ && $l =~ /"thread":\{"id":"([^"]+)"/) {
            $thread = $1;
            $send->('{"id":3,"method":"turn/start","params":{"threadId":"' . $thread . '","input":[{"type":"text","text":"Read api rules and work there.","text_elements":[]}]}}');
        } elsif ($l =~ /^\{"id":("[^"]*"|\d+),"method"/ || ($l =~ /"method"/ && $l =~ /"id":/ && $l !~ /"result"|"error"/)) {
            my ($id) = $l =~ /"id":("[^"]*"|\d+)/;
            $send->('{"id":' . $id . ',"result":{"decision":"accept"}}');
        }
        if ($l =~ /"method":"turn\/completed"/) { print $out "== turn completed\n"; kill 'TERM', $pid; exit 0; }
    }
}
print $out "== no turn/completed in time\n";
kill 'TERM', $pid;
