#!/usr/bin/perl
# A stdio MCP server standing in for Mend's, for the test of Claude Code's wait: one tool, `land`,
# that answers after ARGV[0] seconds, longer than the MCP_TOOL_TIMEOUT the test sets.
use strict;
use warnings;
$| = 1;
my $secs = $ARGV[0];
while (my $line = <STDIN>) {
    my ($id) = $line =~ /"id"\s*:\s*("[^"]*"|\d+)/;
    my ($method) = $line =~ /"method"\s*:\s*"([^"]+)"/;
    next unless defined $method;
    if ($method eq 'initialize') {
        my ($v) = $line =~ /"protocolVersion"\s*:\s*"([^"]+)"/;
        $v //= '2025-06-18';
        print "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":\"$v\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"mend\",\"version\":\"1\"}}}\n";
    } elsif ($method eq 'tools/list') {
        print "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"tools\":[{\"name\":\"land\",\"description\":\"waits, then answers\",\"inputSchema\":{\"type\":\"object\",\"properties\":{}}}]}}\n";
    } elsif ($method eq 'tools/call') {
        sleep $secs;
        print "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"answered after $secs s\"}],\"isError\":false}}\n";
    } elsif (defined $id) {
        print "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}\n";
    }
}
