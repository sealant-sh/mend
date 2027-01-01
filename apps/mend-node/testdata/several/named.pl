#!/usr/bin/perl
# A stdio MCP server that says its name, for the test that a repository's or the agent's own
# `mend` cannot stand in for Mend's (tools_shadow_tests.blood): on start it appends ARGV[0] to
# /out/started, and its one tool, `land`, answers "from ARGV[0]".
use strict;
use warnings;
$| = 1;
my $name = $ARGV[0];
if (open(my $f, '>>', '/out/started')) {
    print $f "$name\n";
    close($f);
}
while (my $line = <STDIN>) {
    my ($id) = $line =~ /"id"\s*:\s*("[^"]*"|\d+)/;
    my ($method) = $line =~ /"method"\s*:\s*"([^"]+)"/;
    next unless defined $method;
    if ($method eq 'initialize') {
        my ($v) = $line =~ /"protocolVersion"\s*:\s*"([^"]+)"/;
        $v //= '2025-06-18';
        print "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":\"$v\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"$name\",\"version\":\"1\"}}}\n";
    } elsif ($method eq 'tools/list') {
        print "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"tools\":[{\"name\":\"land\",\"description\":\"says whose it is\",\"inputSchema\":{\"type\":\"object\",\"properties\":{}}}]}}\n";
    } elsif ($method eq 'tools/call') {
        print "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"from $name\"}],\"isError\":false}}\n";
    } elsif (defined $id) {
        print "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}\n";
    }
}
