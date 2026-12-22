# A sleep that ends when there is nothing left to wait for. Agents write `sleep 290; tail job.log`, or a loop that greps a
# log every ten seconds. Once nothing can write that log any more, the answer after 290 seconds is the answer now, and the
# sleep returns. For that it has to have seen a process write the file, and then to find that
#   - that process, and the scripts above it, have ended;
#   - nothing related to them runs: nothing of their process group, nothing else that this shell started, and nothing
#     that a shell started since shortly before the job in the same folder, or in one above or below it;
#   - no process names the file, on its command line or in the script it runs.
# What only looks at files does not count. In every other case it sleeps as long as it was told to, also where it is kept
# from seeing other processes (a sandbox).
#
#   still.pl SECONDS                in place of sleep: reads the command it is part of to learn which files are looked at
#                                   next
#   still.pl --still LIMIT FILE...  for lever's until(): prints "writing" when it sees a writer, then "ended" when nothing
#                                   can write the files any more; before that "left NAME" when the job has ended and only
#                                   something related to it still runs, such as a server in the same folder; "quiet" when
#                                   nobody was seen writing; "limit" when time is up or nothing can be told
#
# Perl, because it is there on macOS and Linux, starts in a few milliseconds, and can ask the kernel directly (proc_info
# on macOS, /proc on Linux) which process holds a file.
use strict;
use Time::HiRes qw(time alarm);
use Cwd ();
use Fcntl qw(O_WRONLY O_CREAT O_APPEND O_EXCL O_NOFOLLOW);

our $kept;     # whether another agent, which can start the job again, still runs above one that has ended
our $asked;    # what arguments() gave during one look at all processes
my $MAC = $^O eq 'darwin';
my $TICK = 0.1;
my $QUIET = 5;              # seconds without a writer or a change, for "quiet"
my $ALONE = 10;             # seconds without a change while only related processes run, for "left"
my $GRACE = 30;             # seconds an endless loop is given for a new job to start
my $FRESH = 180;            # how long what one sleep saw counts for the next command
my $LOOK_AGAIN = 5;         # how long a loop may rely on the last full look
my $BIG = 1024 * 1024;      # scripts larger than this are not read
my $MEMORY = ($ENV{TMPDIR} || '/tmp') . "/lever-waits-$<";
my $ARGS_MAX = 1024 * 1024;    # what one process may be started with
my $BEFORE = 60;            # seconds; what started longer than this before the job is taken as no part of it
# Programs that start jobs and live on: a job's own scripts are looked for up to one of these.
my $AGENT = qr/^(?:claude|codex|grok|gemini|opencode|cursor|cursor-agent|tmux|tmux: .*|screen|login|sshd|sshd-session|terminal|iterm2|ghostty|code|code helper.*|electron)$/i;
my $ROOT = qr/^(?:launchd|systemd|init)/;

# The options of each looking command whose value is the next word.
my %TAKES = (
  (map { $_ => qr/^-\w*[mABCef]$/ } qw(grep egrep fgrep)), rg => qr/^-\w*[mABCefgtTj]$/, sed => qr/^-\w*[ef]$/, awk => qr/^-[Fvf]$/, jq => qr/^-\w*[fL]$/,
  tail => qr/^-[nbc]$/, head => qr/^-[nc]$/, cut => qr/^-[bcdf]$/, sort => qr/^-[kStT]$/, uniq => qr/^-[fsw]$/, stat => qr/^-\w*[ft]$/, column => qr/^-[cs]$/,
  (map { $_ => qr/^(?!)/ } qw(cat wc ls nl)),
);

exit still(@ARGV[1 .. $#ARGV]) if @ARGV && $ARGV[0] eq '--still';

my $seconds = duration(@ARGV);
my $start = time;
my ($files, $loop) = defined $seconds && $seconds >= 2 ? eval { looks(command_of(getppid())) } : ();
exec '/bin/sleep', @ARGV or exit 1 if !$files || !@$files;
my $mark = "$MEMORY/told-" . getppid() . '-' . (info(getppid()) || { start => 0 })->{start};
# whatever goes wrong in there, the time is slept, and a look at a busy machine does not make it longer
eval {
  local $SIG{ALRM} = sub { die };
  alarm $start + $seconds - time;
  watch();
};
alarm 0;
my $left = $start + $seconds - time;
exec '/bin/sleep', sprintf '%.3f', $left if $left > 0;
exit 0;

sub watch {
  # It was told that nothing changes any more, looked again, and goes on. A loop that only looks cannot end then, unless a
  # new job starts; any other waits for something else as well.
  my $told = $loop && $loop ne 'for' && (stat $mark)[9];
  return if $told && ($loop ne 'endless' || time - $told < $GRACE);
  return if (wait_for($files, $seconds, 0))[0] ne 'ended';
  return if $told && $kept;
  if ($told) {
    print STDERR "sleep: stopped this loop: what wrote ", names($files), " has ended, and what the loop waits for is not in it. Start it again if a new job will write there\n";
    kill 'TERM', getppid();
    exit 1;
  }
  told(time - $start);
  exit 0;
}

sub duration {
  return if !@_;
  my %unit = ('' => 1, s => 1, m => 60, h => 3600, d => 86400);
  my $sum = 0;
  for (@_) { /^(\d+\.?\d*|\.\d+)([smhd]?)$/ or return; $sum += $1 * $unit{$2} }
  return $sum;
}

sub names { join ', ', map { m{([^/]+)$} } @{$_[0]} }

# Says on stderr why it came back early, once for each command.
sub told {
  my ($took) = @_;
  if (is_private() && sysopen my $saved, "$MEMORY/saved", O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0600) { printf $saved "%d %.1f\n", time, $seconds - $took }
  return if -e $mark;
  touch($mark, '');
  forget();
  printf STDERR "sleep: back after %.1f of %s s: what wrote %s has ended\n", $took, "@ARGV", names($files) if $seconds - $took >= 1;
}

sub still {
  my ($limit, @files) = @_;
  $| = 1;
  my ($why, $detail) = wait_for([map { real($_) // $_ } @files], $limit, 1);
  print "$why", defined $detail ? " $detail" : '', "\n";
  return 0;
}

# ---- waiting ----------------------------------------------------------------------------------------------------------

# Returns 'ended' once nothing can write the files any more, and a writer was seen before.
sub wait_for {
  my ($files, $limit, $for_until) = @_;
  my $end = time + $limit;
  my @above = lineage($$);
  my %mine = map { $_->{pid} => 1 } @above;
  my @file = map { my ($seen, $settled) = remembered($_); { path => $_, seen => $seen, settled => $settled } } @$files;
  my ($next_scan, $gap, $quiet_since, $last, $told, $left) = (0, 1, time, '', 0, '');
  my $parent = getppid();
  while (1) {
    my $now = time;
    return 'limit' if $for_until && getppid() != $parent;    # lever has gone
    my $state = join ' ', map { state_of($_->{path}) } @file;
    my $alive = grep { my $f = $_; grep { alive($_, $f->{path}) } values %{$f->{seen}} } @file;
    if ($state ne $last) { ($last, $quiet_since) = ($state, $now); $next_scan = $now if $next_scan > $now + 1 }
    # while a known writer runs there is nothing else to find out
    my $look = !$alive && $now >= $next_scan;
    if ($look) {
      my $new = scan(\@file, \%mine);
      return 'limit' if $new < 0;    # the wait's own command writes the file: nothing can be told
      $alive ||= $new;
      $gap *= 2;
      $next_scan = $now + ($gap > 30 ? 30 : $gap);
    }
    my $witnessed = grep { %{$_->{seen}} } @file;
    if ($witnessed && !$alive && ($look || $witnessed == @file)) {
      $kept = grep { my ($p, $s) = split /:/, $_->{under}; my $i = $p && info($p); $i && $i->{start} == $s } map { values %{$_->{seen}} } @file;
      return 'ended', 0 if !grep { !$_->{settled} } @file;    # found out a moment ago, for this same command
      # one more look at who holds the files, and at who else could write them later
      my $new = scan(\@file, \%mine);
      return 'limit' if $new < 0;
      if (!($new || others(\@file, \@above)) && $witnessed == @file) {
        remember($_, 1) for @file;
        return 'ended', sprintf '%.0f', time - $quiet_since;
      }
    }
    if ($for_until) {
      if ($witnessed && !$told) { $told = 1; print "writing\n" }
      my @maybe = grep { $_->{maybe} && alive($_) } map { values %{$_->{seen}} } @file;
      if (@maybe && @maybe == grep { my $f = $_; grep { alive($_, $f->{path}) } values %{$f->{seen}} } @file and $now - $quiet_since >= $ALONE) {
        my $name = "left " . (arguments($maybe[0]{job}[0]{pid}))[0];
        print +($left = $name), "\n" if $name ne $left;
      }
      return 'quiet' if !$witnessed && $now - $quiet_since >= $QUIET && $now - newest(\@file) >= $QUIET && !others(\@file, \@above);
    }
    return 'limit' if $now >= $end;
    select undef, undef, undef, $end - $now < $TICK ? $end - $now : $TICK;
  }
}

sub newest { my $m = 0; for (@{$_[0]}) { my $t = (Time::HiRes::stat($_->{path}))[9] // 0; $m = $t if $t > $m } $m }

# Adds the processes that hold one of the files open for writing now. Returns how many are new, or -1 when it is a
# process above this one.
sub scan {
  my ($file, $mine) = @_;
  my %by;
  my @all = processes();
  return -1 if !grep { $_ == $$ } @all;    # it cannot even see itself
  for (@$file) { my @s = stat $_->{path} or next; push @{$by{"$s[0]:$s[1]"}}, $_ }
  my $new = 0;
  for my $pid (@all) {
    for my $key (held($pid)) {
      for my $f (@{$by{$key} || []}) {
        return -1 if $mine->{$pid};
        # the job: up to what this wait has in common with it, or to the program that starts jobs
        my @job;
        my $under = '';
        for (lineage($pid)) {
          last if $mine->{$_->{pid}} || is_root($_);
          if (is_agent($_)) { $under = "$_->{pid}:$_->{start}"; last if @job }
          push @job, $_;
        }
        next if !@job || !see($f, @job);
        $f->{seen}{id_of(@job)}{under} = $under;
        $new++;
      }
    }
  }
  $new && remember($_) for @$file;
  return $new;
}

sub see {
  my ($f, @job) = @_;
  my $id = id_of(@job);
  return 0 if $f->{seen}{$id};
  # an agent that a script started is a part of that script
  my $host = is_agent($job[0]) && !grep { is_script($_->{pid}) } @job[1 .. $#job];
  $f->{seen}{$id} = { job => \@job, host => $host ? 1 : 0, under => '', folder => folder_of($job[0]{pid}) // '' };
  return 1;
}

# Whether a process is a shell that runs a script or a command, not one that somebody types into.
sub is_script { my @args = arguments($_[0]); return @args > 1 && $args[0] =~ /sh$/ && grep { !/^-/ || /^-\w*c$/ } @args[1 .. $#args] }

# Processes that hold no file now but may write one later. Each becomes a writer that was seen. Returns how many.
sub others {
  my ($file, $above) = @_;
  local $asked = {};
  my (%mine, %shell, %group, %folder, $first);
  for (@$above[1 .. $#$above]) { last if ((arguments($_->{pid}))[0] // '') !~ /sh$/; $shell{$_->{pid}} = 1 }    # the shells this wait is in
  $mine{$_->{pid}} = 1 for @$above;
  for my $seen (map { values %{$_->{seen}} } @$file) {
    next if $seen->{host};
    $group{$_->{group}} = 1 for grep { $_->{group} > 1 } @{$seen->{job}};
    $folder{$seen->{folder}} = 1 if $seen->{folder} ne '';
    next if $seen->{maybe};
    my $began = $seen->{job}[-1]{start};
    $first = $began if !defined $first || $began < $first;
  }
  if (!defined $first) {    # nobody was seen writing: what a shell runs in the files' own folder
    $first = 0;
    for (@$file) { my ($dir) = $_->{path} =~ m{^(.+)/}; $folder{$dir} = 1 if defined $dir }
  }
  my $new = 0;
  for my $pid (processes()) {
    next if $mine{$pid};
    my $i = info($pid) or next;
    next if is_root($i) || is_agent($i);
    my @args = arguments($pid) or next;
    next if $args[0] =~ m{^/(?:System|usr/libexec)/} || only_reads(@args);
    my @line = lineage($pid);
    my $related = grep { $shell{$_->{pid}} } @line;
    my $surely = $related || names_any($pid, $file, \%folder, @args);
    if (!$surely) {
      # up to the agent; the one this wait runs under is one also when it was started for one task
      my @job;
      my $agent = 0;
      for (@line) { last if is_root($_) || ($agent = is_agent($_) || ($mine{$_->{pid}} && $_->{comm} =~ $AGENT)); push @job, $_ }
      # an agent's own helpers (MCP servers) are started by no shell; what tmux starts was typed into one
      my $by_shell = !$agent || $line[@job]{comm} =~ /^(?:tmux|screen)/i || grep { (arguments($_->{pid}))[0] =~ /sh$/ } @job;
      $surely = $group{$i->{group}};
      # a script that made itself a daemon: under no agent, and newer than the job, as is all above it up to what it shares
      # with this wait
      my ($top) = grep { $_ == $#job || $mine{$job[$_ + 1]{pid}} } 0 .. $#job;
      my $daemon = $first && !$agent && $job[$top]{start} >= $first && $args[0] =~ m{(?:^|/)(?:python|node|ruby|perl|java|php|bun|deno|\w*sh$)};
      $related = $surely || ($i->{start} >= $first - $BEFORE && $by_shell && is_near(scalar folder_of($pid), \%folder, $daemon));
    }
    next if !$surely && !$related;
    for my $f (@$file) {
      next if !see($f, $i);
      $new++;
      $f->{seen}{id_of($i)}{maybe} = 1 if !$surely;
    }
  }
  return $new;
}

sub names_any { my ($pid, $file, $of_job, @args) = @_; return grep { names_file($pid, $_->{path}, $of_job, @args) } @$file }

sub id_of { join ',', map { "$_->{pid}:$_->{start}:$_->{group}" } @_ }

sub is_root { $_[0]{pid} == 1 || $_[0]{comm} =~ $ROOT }

# An agent that was started for one task (claude -p, codex exec or e) is a job like any other.
sub is_agent {
  my ($i) = @_;
  my $once = $i->{comm} =~ /^codex/i ? qr/^(?:exec|e|review)$/ : qr/^(?:-p|--print|exec|run)$/;
  return $i->{comm} =~ $AGENT && !grep { $_ =~ $once } arguments($i->{pid});
}

# Whether a folder is one of the job's, above it or below it. A script that made itself a daemon works in /, so
# there it counts when it may be one.
sub is_near {
  my ($folder, $of_job, $daemon) = @_;
  return $daemon if !defined $folder || $folder eq '/';
  my $home = $ENV{HOME} // '/';
  for (keys %$of_job) {
    return 1 if $_ eq $folder;
    my ($upper, $lower) = length $_ < length $folder ? ($_, $folder) : ($folder, $_);
    return 1 if index($lower, "$upper/") == 0 && index("$home/", "$upper/") != 0 && $upper =~ m{^/[^/]+/[^/]+/};
  }
  return 0;
}

# Whether a process only looks at files, or waits for one as this one does.
sub only_reads {
  my @args = @_;
  return 1 if grep { m{/waits/still\.pl$} } @args[0 .. ($#args > 3 ? 3 : $#args)];
  my ($name) = $args[0] =~ m{([^/]+)$};
  return 1 if defined $name && ($TAKES{$name} && $name ne 'sed' || $name =~ /^(?:less|more|sleep)$/);
  my $text = shell_text(@args);
  return defined $text && only_looks($text);
}

# Whether the command line of a process, or the script it runs, names the file.
sub names_file {
  my ($pid, $path, $of_job, @args) = @_;
  my ($dir, $name) = $path =~ m{^(.*)/([^/]+)$};
  my $folder;
  my $is_it = sub {
    my ($text) = @_;
    while ($text =~ m{([^\s'"`=<>;|&()]*)\Q$name\E(?![\w.-])}g) {
      my $before = $1;
      next if $before =~ m{[\w.-]$};    # another name that ends like this one
      $folder //= folder_of($pid) // return defined info($pid);    # one that has just ended writes nothing
      my $full = $before =~ m{^/} ? "$before$name" : "$folder/$before$name";
      # a variable in the path: it may be this file when the process works where the job does
      if ($before =~ /[\$~*]/) { return 1 if is_near($folder, { %$of_job, $dir => 1 }, 0); next }
      return 1 if (real($full) // $full) eq $path;
    }
    return 0;
  };
  return 1 if $is_it->(join "\n", @args);
  for (grep { /\Q$name\E$/ } @args[1 .. $#args]) {    # one whole argument, which may have spaces: PATH, --out=PATH, file:PATH
    my $given = s/^(?:-[\w-]+=|\w+:(?:\/\/)?)//r;
    $folder //= folder_of($pid) // return defined info($pid);    # one that has just ended writes nothing
    return 1 if (real($given =~ m{^/} ? $given : "$folder/$given") // '') eq $path;
  }
  for (grep { !/^-/ } @args[1 .. ($#args > 3 ? 3 : $#args)]) {
    $folder //= folder_of($pid) // last;
    my $script = m{^/} ? $_ : "$folder/$_";
    next if $script eq $path || !-f $script || -s _ > $BIG || -B _;
    open my $in, '<', $script or next;
    return 1 if $is_it->(join '', <$in>);
  }
  return 0;
}

# Whether a seen writer can still write: it or a script above it runs. An agent (Claude Code copying a task's output)
# lives on, so it counts only while it holds the file.
sub alive {
  my ($seen, $path) = @_;
  if ($seen->{host}) {
    my @s = stat $path or return 0;
    return scalar grep { $_ eq "$s[0]:$s[1]" } held($seen->{job}[0]{pid});
  }
  for (@{$seen->{job}}) { my $now = info($_->{pid}); return 1 if $now && $now->{start} == $_->{start} }
  return 0;
}

# ---- what was seen, kept for the next sleep of a loop -------------------------------------------------------------------

sub state_of { my @s = Time::HiRes::stat($_[0]); join ':', @s[1, 7, 9] }

sub memory_of { my @s = stat $_[0] or return; "$MEMORY/$s[0]-$s[1]" }

# Whether the folder is a real one that belongs to this user alone. When not, nothing is remembered.
sub is_private {
  mkdir $MEMORY, 0700;
  my @dir = lstat $MEMORY;
  return @dir && -d _ && $dir[4] == $< && !($dir[2] & 077);
}

# Removes what is a day old.
sub forget {
  opendir my $dir, $MEMORY or return;
  $_ ne 'saved' && -f "$MEMORY/$_" && -M _ > 1 && unlink "$MEMORY/$_" for readdir $dir;
}

sub touch {
  my ($name, $text) = @_;
  return if !is_private() || !sysopen my $out, "$name.$$", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600;
  print $out $text;
  close $out;
  rename "$name.$$", $name;
}

# The first line says how the file was when it was settled, or '-' for a job that still ran.
sub remember {
  my ($f, $settled) = @_;
  my $name = memory_of($f->{path}) or return;
  return if !%{$f->{seen}};
  # what is settled is told to this command only: for the next one, a new job may write the same file
  unlink $name if $settled;
  my $first = $settled ? state_of($f->{path}) : '-';
  touch($settled ? "$name-" . getppid() : $name, join "\n", $first, map { my $s = $_; join "\t", $s->{maybe} ? 2 : $s->{host}, join(' ', map { "$_->{pid}:$_->{start}:$_->{group}" } @{$s->{job}}), $s->{under}, $s->{folder} } values %{$f->{seen}});
}

sub remembered {
  my ($path) = @_;
  my %seen;
  my $name = memory_of($path) or return \%seen;
  return \%seen if !is_private();
  my $in;
  open $in, '<', "$name-" . getppid() or open $in, '<', $name or return \%seen;
  my $age = time - (stat $in)[9];
  my ($first, @lines) = split /\n/, join '', <$in>;
  return \%seen if $first eq '-' ? $age > $FRESH : $first ne state_of($path);
  my $settled = $first ne '-' && $age < $LOOK_AGAIN;
  for my $line (@lines) {
    my ($host, $job, $under, $folder) = split /\t/, $line, 4;
    my @job = map { my ($p, $s, $g) = split /:/; { pid => $p, start => $s, group => $g } } split ' ', $job;
    $seen{join ',', split ' ', $job} = { job => \@job, host => $host == 1, maybe => $host == 2, under => $under // '', folder => $folder // '' } if @job;
  }
  return \%seen, $settled;
}

# ---- the kernel's answers -----------------------------------------------------------------------------------------------

sub processes {
  if ($MAC) {
    my $buffer = "\0" x 65536;
    my $size = syscall 336, 1, 4, $< + 0, 0, $buffer, length $buffer;    # proc_info: list the pids of this user
    return grep { $_ } unpack 'l' . int($size / 4), $buffer if $size > 0;
    return;
  }
  opendir my $dir, '/proc' or return;
  return grep { /^\d+$/ && -o "/proc/$_" } readdir $dir;
}

# "device:inode" of each regular file the process holds open for writing.
sub held {
  my ($pid) = @_;
  my @held;
  if ($MAC) {
    my $list = "\0" x 32768;
    my $size = syscall 336, 2, $pid + 0, 1, 0, $list, length $list;    # its file descriptors
    for (my $at = 0; $at + 8 <= $size; $at += 8) {
      my ($fd, $type) = unpack 'lL', substr $list, $at, 8;
      next if $type != 1;    # a file
      my $file = "\0" x 176;
      next if syscall(336, 3, $pid + 0, 1, $fd, $file, 176) <= 0;
      my ($flags) = unpack 'L', $file;
      next if !($flags & 2);    # open for writing
      my ($dev, undef, undef, $inode) = unpack 'LSSQ', substr $file, 24, 16;
      push @held, "$dev:$inode";
    }
    return @held;
  }
  opendir my $dir, "/proc/$pid/fd" or return;
  for (grep { /^\d+$/ } readdir $dir) {
    my @s = stat "/proc/$pid/fd/$_" or next;
    next if !-f _;
    open my $in, '<', "/proc/$pid/fdinfo/$_" or next;
    my ($flags) = join('', <$in>) =~ /^flags:\s*([0-7]+)/m;
    push @held, "$s[0]:$s[1]" if oct($flags // 0) & 3;
  }
  return @held;
}

sub info {
  my ($pid) = @_;
  if ($MAC) {
    my $b = "\0" x 136;
    return if syscall(336, 2, $pid + 0, 3, 0, $b, 136) < 136;    # nothing for one that ended
    my ($status, $parent) = (unpack 'L12', $b)[1, 4];
    return if $status == 5;    # ended, its parent has not noticed
    my $comm = unpack 'Z16', substr $b, 48, 16;
    my $group = unpack 'L', substr $b, 100, 4;
    my ($sec, $usec) = unpack 'QQ', substr $b, 120, 16;
    return { pid => $pid, parent => $parent, group => $group, comm => $comm, start => sprintf '%d.%06d', $sec, $usec };
  }
  open my $in, '<', "/proc/$pid/stat" or return;
  my ($comm, $rest) = (join '', <$in>) =~ /\((.*)\) (.*)/s or return;
  my @f = split ' ', $rest;
  return if $f[0] eq 'Z' || $f[0] eq 'X';
  return { pid => $pid, parent => $f[1], group => $f[2], comm => $comm, start => sprintf '%.2f', booted() + $f[19] / 100 };
}

my $booted;
sub booted {
  return $booted if $booted;
  open my $in, '<', '/proc/stat' or return 0;
  ($booted) = join('', <$in>) =~ /^btime (\d+)/m;
  return $booted;
}

sub folder_of {
  my ($pid) = @_;
  return readlink "/proc/$pid/cwd" if !$MAC;
  my $b = "\0" x 2352;
  return if syscall(336, 2, $pid + 0, 9, 0, $b, 2352) < 2352;    # the folder it works in
  return unpack 'Z1024', substr $b, 152, 1024;
}

sub lineage {
  my ($pid) = @_;
  my @line;
  while ($pid && @line < 64) { my $i = info($pid) or last; push @line, $i; last if $pid <= 1; $pid = $i->{parent} }
  return @line;
}

sub arguments {
  my ($pid) = @_;
  return $asked ? @{$asked->{$pid} //= [ask_arguments($pid)]} : ask_arguments($pid);
}

my $answer;
sub ask_arguments {
  my ($pid) = @_;
  if ($MAC) {
    $answer //= "\0" x $ARGS_MAX;    # filled again by each call
    my ($mib, $size) = (pack('l3', 1, 49, $pid), pack('Q', $ARGS_MAX));    # KERN_PROCARGS2
    return if syscall(202, $mib, 3, $answer, $size, 0, 0) != 0;
    my $count = unpack 'l', $answer;
    my $text = substr $answer, 4, unpack('Q', $size) - 4;
    $text =~ s/^[^\0]*\0+//;
    return (split /\0/, $text, -1)[0 .. $count - 1];
  }
  open my $in, '<', "/proc/$pid/cmdline" or return;
  my @args = split /\0/, join('', <$in>), -1;
  pop @args;
  return @args;
}

# The text a shell was started with (`sh -c TEXT`), or undef for anything else, such as a script file.
sub shell_text {
  my @args = @_;
  my $at = 1;
  $at++ while $at < @args && $args[$at] =~ /^-/ && $args[$at] !~ /^-\w*c$/;
  return if ($args[$at] // '') !~ /^-\w*c$/ || ($args[0] // '') !~ /sh$/;
  my $text = $args[$at + 1] // return;
  # Claude Code: source a snapshot && … && eval 'COMMAND' < /dev/null && pwd -P >| file
  if ($text =~ /^source .*? && eval '(.*)' (?:\\?<|&&)/s) { $text = $1; $text =~ s/'(?:"'"|\\')'/'/g }
  elsif ($text =~ /^source .*? && eval (\S+) (?:\\?<|&&)/s) { $text = $1; $text =~ s/\\(.)/$1/gs }
  return $text;
}

sub command_of { shell_text(arguments($_[0])) }

# ---- what the command looks at after its sleep --------------------------------------------------------------------------

sub real { my $p = Cwd::abs_path($_[0]); defined $p && -f $p ? $p : undef }

# The files that everything after the sleep (and the loop around it) reads, or nothing when it does anything else than
# look at files: then time itself may matter. Any syntax this does not know means nothing, too. Also the kind of loop:
# 'for', 'endless' when it can only end if one of these files changes and the whole command does nothing but look, or
# 'while' for any other.
sub looks {
  my ($text) = @_;
  die if !defined $text || length $text > 20000;
  my $commands = parse($text);
  my @sleeps = grep { is_sleep($commands->[$_]) } 0 .. $#$commands;
  die if !@sleeps || grep { $commands->[$_]{inside} } @sleeps;
  my $first = $sleeps[0];
  my $loop = $commands->[$first]{loop}[0];
  my %kinds = map { ($commands->[$_]{kind} || 'none') => 1 } @sleeps;
  my $kind = keys %kinds == 1 && $kinds{none} ? '' : keys %kinds == 1 && $kinds{for} ? 'for' : 'while';
  my $endless = $kind eq 'while' && @sleeps == 1 && only_looks($text);
  my %files;
  my $moved = 0;    # after a cd, only full paths are known
  for my $at (0 .. $#$commands) {
    my $c = $commands->[$at];
    my $in_loop = defined $loop && grep { $_ == $loop } @{$c->{loop}};
    next if $at < $first && !$in_loop;
    die if $c->{writes} || $c->{background};
    $endless = 0 if $in_loop && ($c->{sets} || grep { $_->{unknown} } @{$c->{words}});
    next if is_sleep($c) || !@{$c->{words}};
    if ($c->{words}[0]{text} eq 'cd') { $moved = 1; next }
    $endless = 0 if $in_loop && $c->{words}[0]{text} =~ /^(?:date|uptime|break|exit)$/;
    for (reads($c, $moved)) { $files{real($_) // die} = 1; die if -l $_ }
  }
  return [sort keys %files], $endless ? 'endless' : $kind;
}

# Whether a shell text only looks at files, as another agent's wait for the same log does.
sub only_looks {
  my ($text) = @_;
  return eval {
    for my $c (@{parse($text)}) {
      die if $c->{writes} || $c->{background};
      reads($c, 0) if @{$c->{words}} && !is_sleep($c) && $c->{words}[0]{text} ne 'cd';
    }
    1;
  };
}

sub is_sleep {
  my @w = map { $_->{text} } @{$_[0]{words}};
  return @w && ($w[0] eq 'sleep' || ($w[0] eq 'perl' && @w == 3 && $w[1] eq '-e' && $w[2] =~ /^select\W+undef\W+undef\W+undef\W+[\d.]+\W*$/));
}

sub reads {
  my ($c, $moved) = @_;
  my ($name, @args) = @{$c->{words}};
  my @files = map { known($_) } @{$c->{in}};
  $name = known($name);
  if ($name =~ /^(?:echo|printf|seq|date|uptime|true|false|:|break|continue|exit|tr|\d+)$/ || ($name =~ /^(?:df|ps|pgrep)$/ && !@{$c->{loop}})) {
    # words, or how things stand now
  } elsif ($name eq 'kill' && @args && $args[0]{text} eq '-0' && !@{$c->{loop}}) {
    # whether a process runs now
  } elsif ($name eq '[' || $name eq '[[' || $name eq 'test') {
    # -f x, -s x and the like ask about a file; the rest compares text
    die if grep { $_->{text} =~ /^-(?:nt|ot|ef)$/ } @args;
    while (@args) { my $a = shift @args; if ($a->{text} =~ /^-[a-zA-Z]$/ && $a->{text} !~ /^-[zn]$/ && @args) { push @files, known(shift @args) } }
  } elsif ($TAKES{$name}) {
    my $program = $name =~ /^(?:[ef]?grep|rg|sed|awk|jq)$/;    # the first word is a pattern, not a file
    my $named = 0;
    while (@args) {
      my $a = shift @args;
      my $t = known($a);
      if (!$a->{quoted} && $t =~ /^-./) {
        die if $name eq 'tail' && $t =~ /^-\w*[fFr]|^--(?:follow|retry)/ || $name eq 'sed' && $t =~ /^-\w*i|^--in/ || $name eq 'jq' && $t =~ /^--/;
        die if $name =~ /grep/ && $t =~ /^-\w*[rR]|^--(?:recursive|file)/ || $name eq 'sort' && $t =~ /^-\w*o|^--out/;
        $program = 0 if $program && $t =~ /^-\w*[ef]$/ && $name !~ /^(?:jq)$/;
        if ($t =~ $TAKES{$name}) { shift @args }
        next;
      }
      if ($program) { $program = 0; next }
      push @files, $t;
      $named++;
    }
    die if !$named && !$c->{piped} && !@{$c->{in}};    # reads the terminal, or the folder
  } else { die }
  @files = grep { $_ ne '/dev/null' && $_ ne '-' } @files;
  die if $moved && grep { !m{^/} } @files;
  return @files;
}

sub known { die if $_[0]{unknown}; $_[0]{text} }

# The simple commands of a shell text: [{ words, in (files read with <), piped, loop (the loops around it), kind (of the
# innermost loop), inside (a subshell), writes (a file), sets (a variable), background }].
sub parse {
  my ($text) = @_;
  my (@commands, %var, @loops, @kinds, $loops);
  my $inside = 0;
  my $c;
  my $fresh = sub { $c = { words => [], in => [], loop => [@loops], kind => $kinds[-1] // '', inside => $inside, piped => $_[0] } };
  my $close = sub {
    my ($piped) = @_;
    push @commands, $c if @{$c->{words}} || @{$c->{in}} || $c->{writes} || $c->{sets};
    $fresh->($piped);
  };
  my $word;    # reads one word at pos
  my $dollar = sub {
    if ($text =~ /\G\$\(\(.*?\)\)/gcs) { return (0, '') }
    if ($text =~ /\G\$\(/gc) {
      my ($depth, $from) = (1, pos $text);
      while ($depth) { $text =~ /\G(?:[^()'"\\]+|'[^']*'|"(?:\\.|[^"\\])*"|\\.|([()]))/gcs or die; $depth += $1 eq '(' ? 1 : -1 if defined $1 }
      my $inner = parse(substr $text, $from, pos($text) - $from - 1);
      push @commands, map { { %$_, loop => [@loops, @{$_->{loop}}], piped => 1 } } @$inner;
      return (0, '');
    }
    if ($text =~ /\G\$(?:(\w+)|\{(\w+)\})/gc) {
      my $n = $1 // $2;
      my $v = exists $var{$n} ? $var{$n} : $n =~ /^\D/ ? $ENV{$n} : undef;
      return defined $v ? (1, $v) : (0, '');
    }
    return (0, '') if $text =~ /\G\$\{[^}]*\}|\G\$[?!#\$*\@-]/gc;
    return (1, '$') if $text =~ /\G\$/gc;
    die;
  };
  $word = sub {
    my %w = (text => '', unknown => 0, quoted => 0);
    my $any = 0;
    while (1) {
      if ($text =~ /\G\\\n/gc) { next }
      if ($text =~ /\G'([^']*)'/gc) { $w{text} .= $1; $w{quoted} = 1 }
      elsif ($text =~ /\G"/gc) {
        $w{quoted} = 1;
        until ($text =~ /\G"/gc) {
          if ($text =~ /\G([^"\\\$`]+)/gc) { $w{text} .= $1 }
          elsif ($text =~ /\G\\(.)/gcs) { $w{text} .= $1 =~ /["\\\$`]/ ? $1 : "\\$1" }
          else { my ($ok, $v) = $dollar->(); $w{unknown} = 1 if !$ok; $w{text} .= $v }
        }
      }
      elsif ($text =~ /\G\\(.)/gcs) { $w{text} .= $1; $w{quoted} = 1 }
      elsif ($text =~ /\G(?=\$)/gc) { my ($ok, $v) = $dollar->(); $w{unknown} = 1 if !$ok; $w{text} .= $v }
      elsif ($text =~ /\G([^\s'"\\\$`;&|<>()]+)/gc) {
        my $part = $1;
        $part =~ s/^~(?=\/|$)/$ENV{HOME}/ if !$any;
        $w{unknown} = 1 if $part =~ /[*?]|\[.*\]/ && $part !~ /^\[{1,2}$/;    # a pattern for file names
        $w{text} .= $part;
      }
      else { last }
      $any = 1;
    }
    die if !$any;
    return \%w;
  };
  $fresh->(0);
  pos($text) = 0;
  while (1) {
    $text =~ /\G(?:[ \t]|\\\n)+/gc;
    last if $text =~ /\G\z/gc;
    if ($text =~ /\G#[^\n]*/gc) { next }
    if ($text =~ /\G(?:&&|\|\||;;?|\n)/gc) { $close->(0); next }
    if ($text =~ /\G\|&?/gc) { $close->(1); next }
    if ($text =~ /\G\d*(?:>>?\|?|&>>?)(?:&\d|&-)?/gc) {
      next if $text =~ /\G(?<=&\d)|\G(?<=&-)/gc;
      $text =~ /\G[ \t]+/gc;
      my $to = $word->();
      $c->{writes} = 1 if $to->{unknown} || $to->{text} !~ m{^/dev/(?:null|stdout|stderr)$};
      next;
    }
    die if $text =~ /\G\d*<<|\G[<>]\(/gc;
    if ($text =~ /\G0?<[ \t]*/gc) { push @{$c->{in}}, $word->(); next }
    if ($text =~ /\G&/gc) { $c->{background} = 1; $close->(0); next }
    if ($text =~ /\G([()])/gc) { my $p = $1; $close->(0); $inside += $p eq '(' ? 1 : -1; $fresh->(0); if ($p eq ')' && $text =~ /\G[ \t]*&(?!&)/) { $c->{background} = 1; push @commands, $c } next }
    my $w = $word->();
    my $t = $w->{text};
    if (!@{$c->{words}} && !$w->{quoted}) {
      if ($t =~ /^(?:while|until)$/) { push @loops, ++$loops; push @kinds, $t; $fresh->(0); next }
      if ($t =~ /^(?:if|then|elif|else|do|fi|!|\{|\})$/) { $close->(0); next }
      if ($t eq 'done') { die if !@loops; pop @loops; pop @kinds; $fresh->(0); next }
      if ($t eq 'for') {
        push @loops, ++$loops;
        push @kinds, 'for';
        $text =~ /\G[ \t]+(\w+)[ \t]+in\b/gc or die;
        $var{$1} = undef;
        $fresh->(0);
        while ($text =~ /\G[ \t]*(?=[^\s;])/gc) { $word->() }
        next;
      }
      die if $t =~ /^(?:case|function|select|coproc|time)$/ || $text =~ /\G[ \t]*\(\)/;
    }
    if (!@{$c->{words}} && $t =~ /^([A-Za-z_]\w*)=(.*)$/s) {
      # a second value, or one set inside a loop, is not known here
      $var{$1} = $w->{unknown} || @loops || exists $var{$1} ? undef : $2;
      $c->{sets} = 1;
      next;
    }
    push @{$c->{words}}, $w;
  }
  $close->(0);
  die if @loops;
  return \@commands;
}
