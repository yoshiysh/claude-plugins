#!/usr/bin/perl
# 偽のコンテナ実行環境。`image inspect`・`run`・`kill`・`build` に、Docker と container の両方の引数の形で答える。
# 形は自分のファイル名で決める（`container` なら container、他は Docker）。道具はホストで動かす。
#
# 本物に合わせる点:
# - コンテナは client と別のセッションで動く。client を殺しても道具は残り、`kill <名前>` だけが止める
# - 道具が始まる前の `kill` は失敗する。止まったコンテナは「終わった」記録を書かない
# - 道具に渡る環境は image のものと `--env` だけで、標準エラーは置き場のファイルに出る
#
# 置き場所: <root>/bin/<自分>・<root>/image/<道具>（無ければ image/tool）・<root>/conf/<鍵>（挙動）・<root>/state（跡）。
# conf/<n>/<鍵> は、n 回目の `run` だけの挙動。conf/<鍵> より先に見る。
# conf/images は、ある image の表（1 行に「道具 指紋 版」）。表が無ければ、どの指紋の image もあり、版は conf/versions（1 行に「道具 版」）。
# conf/linger_ms は、「終わった」を書いてからコンテナが無くなるまでの時間。
# conf/entry_limit があれば、本物の入口と同じに、上限秒を過ぎた道具を止めて timed_out=1 を書く。
# conf/crash で実行環境ごと落ちる（`start` は道具が始まる前、`run` は後）。その後は全ての命令が失敗し、コンテナの行方は分からない。
# 取り決めと違う呼び方は state/violations に残して 125 で終わる。
use strict;
use warnings;
use POSIX qw(setsid getuid getgid WNOHANG);
use Time::HiRes qw(time sleep);

my ($root, $kind) = $0 =~ m{^(/.*)/bin/([^/]+)$} or die "絶対パスで呼ぶ: $0";
my $apple = $kind eq 'container';
my @call = @ARGV;
# 今の命令が何回目の `run` のものか。
my $nth;

sub conf {
    my ($key, $default) = @_;
    return (defined $nth ? slurp("$root/conf/$nth/$key") : undef) // slurp("$root/conf/$key") // $default;
}

# 名前 $name のコンテナは何回目の `run` か。
sub nth_run {
    my ($name) = @_;
    my @runs = split /\n/, slurp("$root/state/runs") // '';
    my ($i) = grep { $runs[$_] =~ /^\Q$name\E\t/ } 0 .. $#runs;
    return defined $i ? $i + 1 : undef;
}

sub put {
    my ($path, $text) = @_;
    open(my $f, '>', "$path.part") or die "$path: $!";
    print $f $text;
    close $f;
    rename "$path.part", $path or die "$path: $!";
}

sub add {
    my ($path, $line) = @_;
    open(my $f, '>>', $path) or die "$path: $!";
    syswrite $f, "$line\n";
}

sub bad {
    add("$root/state/violations", "$_[0]: @call");
    syswrite STDERR, "fake: 取り決めと違う: $_[0]\n";
    exit 125;
}

sub fail {
    my ($code, $message) = @_;
    syswrite STDERR, "$message\n";
    exit $code;
}

# $pid とその子孫。
sub tree {
    my %children;
    for (`/bin/ps -A -o pid=,ppid=`) {
        push @{ $children{$2} }, $1 if /(\d+)\s+(\d+)/;
    }
    my @found = @_;
    for (my $i = 0; $i < @found; $i++) { push @found, @{ $children{ $found[$i] } || [] } }
    return @found;
}

sub slurp { open(my $f, '<', $_[0]) or return undef; local $/; scalar <$f> }

add("$root/state/calls", "@call");
bad("利用者の環境変数が client に渡った") if grep { defined $ENV{$_} } qw(ISABELLE_LEAK LEAN_LEAK);

my $command = shift @ARGV // '';
my $down = $apple ? 'Error: XPC connection error: Connection invalid' : 'Cannot connect to the Docker daemon';
fail(1, $down) if $command ne 'reap' && -e "$root/state/down";
if ($command eq 'image') { image_inspect() }
elsif ($command eq 'run') { run() }
elsif ($command eq 'kill') { stop() }
elsif ($command eq 'builder' && $apple) { builder_status() }
elsif ($command =~ /^buildx?$/) { build() }
elsif ($command eq 'reap') { reap() }
bad("知らないコマンド");

# 今ある builder。container の build は、これと違う CPU・メモリを渡すと builder を作り直してしまう。
sub builder_status {
    bad("builder status --format json でない") unless "@ARGV" eq 'status --format json';
    my $mode = conf('builder', 'ok');
    fail(1, 'Error: builder exploded') if $mode eq 'fail';
    if ($mode ne 'ok') { syswrite STDOUT, "$mode\n"; exit 0 }
    syswrite STDOUT, '[{"configuration":{"id":"buildkit","resources":{"cpuOverhead":1,"cpus":3,"memoryInBytes":5368709120}},"id":"buildkit"}]' . "\n";
    exit 0;
}

sub build {
    if (conf('builder', '') eq '[]') { bad("無い builder の CPU かメモリを渡した") if "@ARGV" =~ /--(cpus|memory)/ }
    elsif ($apple) {
        my ($cpus) = "@ARGV" =~ /--cpus[ =](\d+)/;
        my ($size, $unit) = "@ARGV" =~ /--memory[ =](\d+)([kmg]?)i?b?(?: |$)/i;
        my %scale = ('' => 1, k => 1024, m => 1024**2, g => 1024**3);
        bad("今の builder と同じ CPU とメモリでない")
            unless ($cpus // 0) == 3 && ($size // 0) * $scale{ lc($unit // '') } == 5368709120;
    }
    my ($tag) = "@ARGV" =~ /--tag[ =](\S+)/ or bad("image の名前を付けない build");
    add("$root/state/built", $tag);
    exit 0;
}

# image の（道具, 指紋, 版）。無ければ空。
sub image_of {
    my ($name) = @_;
    my ($tool, $tag) = $name =~ /^loom-(z3|tlc|alloy|clingo|isabelle|lean|verus|lemmascript|check-evidence):([0-9a-f]{16})$/ or bad("image の名前");
    my $table = conf('images');
    unless (defined $table) {
        my ($version) = conf('versions', '') =~ /^\Q$tool\E (\S+)$/m or bad("conf/versions に $tool の版が無い");
        return ($tool, $tag . '0' x 48, $version);
    }
    for (split /\n/, $table) {
        my @row = split ' ';
        return @row if $row[0] eq $tool && substr($row[1], 0, 16) eq $tag;
    }
    return;
}

sub image_inspect {
    bad("image inspect <名前> でない") unless @ARGV == 2 && $ARGV[0] eq 'inspect';
    my ($tool, $full, $version) = image_of($ARGV[1]);
    my $mode = conf('image', 'ok');
    fail(1, $down) if $mode eq 'down';
    if ($mode eq 'hang') { sleep 600; exit 1 }
    my $built = grep { $_ eq $ARGV[1] } split /\n/, slurp("$root/state/built") // '';
    unless ($tool && ($mode eq 'ok' || $built)) {
        syswrite STDOUT, "[]\n" unless $apple;
        fail(1, $apple ? "Error: image not found: $ARGV[1]" : "Error: No such image: $ARGV[1]");
    }
    my $labels = sub { qq({"loom.tool.version":"$_[0]","loom.image.fingerprint":"$_[1]"}) };
    my $own = $labels->($version, $full);
    my $digest = 'sha256:' . 'd' x 64;
    unless ($apple) {
        syswrite STDOUT, qq([{"Id":"$digest","RepoTags":["$ARGV[1]"],"Config":{"Labels":$own}}]\n);
        exit 0;
    }
    my $arch = (POSIX::uname())[4] =~ /^(arm64|aarch64)$/ ? 'arm64' : 'amd64';
    my $other = $arch eq 'arm64' ? 'amd64' : 'arm64';
    my $variant = sub {
        my ($a, $config) = @_;
        qq({"config":{"architecture":"$a","os":"linux","config":$config},"platform":{"architecture":"$a","os":"linux"},"digest":"sha256:) . 'e' x 64 . '"}';
    };
    my $variants = join ',',
        $variant->($other, '{"Labels":' . $labels->('OtherArch', 'f' x 64) . '}'),
        $variant->('unknown', '{}'), $variant->($arch, qq({"Labels":$own}));
    syswrite STDOUT, qq([{"configuration":{"name":"$ARGV[1]","descriptor":{"digest":"$digest"}},"variants":[$variants]}]\n);
    exit 0;
}

sub run {
    my (%one, @mounts, %env);
    my %bare = map { $_ => 1 } qw(--rm -i);
    my %valued = map { $_ => 1 } qw(--name --network --memory --user), $apple ? '--progress' : qw(--memory-swap --pull);
    while (@ARGV && $ARGV[0] =~ /^-/) {
        my $flag = shift @ARGV;
        if ($bare{$flag}) { $one{$flag} = 1; next }
        my $value = shift @ARGV;
        if ($flag eq '--volume') {
            my $path = substr($value, 0, (length($value) - 1) / 2);
            bad("mount が <host>:<同じパス> でない") unless $path =~ m{^/} && $value eq "$path:$path" && -d $path;
            push @mounts, $path;
        } elsif ($flag eq '--env') {
            my ($k, $v) = $value =~ /^([^=]+)=(.*)$/s or bad("--env が K=V でない");
            $env{$k} = $v;
        } elsif ($valued{$flag}) {
            bad("$flag が 2 つ") if exists $one{$flag};
            $one{$flag} = $value;
        } else { bad("知らない flag $flag") }
    }
    my ($image, $limit, $box, @args) = @ARGV;
    bad("--rm と -i") unless $one{'--rm'} && $one{'-i'};
    bad("ネットワークを切っていない") unless ($one{'--network'} // '') eq 'none';
    my ($memory) = ($one{'--memory'} // '') =~ /^(\d+)b$/ or bad("--memory <bytes>b が無い");
    bad("4 GiB に余裕を足した上限でない") unless $memory > 4 * 1024**3;
    if ($apple) { bad("--progress none が無い") unless ($one{'--progress'} // '') eq 'none' }
    else {
        bad("swap を使える") unless ($one{'--memory-swap'} // '') eq $one{'--memory'};
        bad("--pull never が無い") unless ($one{'--pull'} // '') eq 'never';
    }
    my $user = $one{'--user'};
    bad("--user が無い") if !defined $user && $^O eq 'linux';
    bad("--user がホストの uid:gid でない") if defined $user && $user ne getuid() . ':' . getgid();
    my ($tool) = image_of($image // '') or bad("無い image");
    bad("上限秒が正の整数でない") unless ($limit // '') =~ /^[1-9]\d*$/;
    my @work = grep { $_ ne ($box // '') } @mounts;
    # check-evidence と z3 は標準入力だけを読むので、作業ディレクトリを持たない
    my $works = $tool =~ /^(check-evidence|z3)$/ ? 0 : 1;
    bad("mount が置き場と、作業ディレクトリ $works つでない") unless @mounts == 1 + $works && @work == $works;
    bad("置き場が作業ディレクトリの中にある") if $works && index("$box/", "$work[0]/") == 0;
    bad("置き場が空でない") if glob("'$box'/*");
    bad("コンテナに渡す環境変数") unless join(' ', sort keys %env) eq ($tool eq 'isabelle' ? 'HOME USER_HOME' : '');

    my $name = $one{'--name'} // '';
    bad("コンテナの名前") unless $name =~ /^[A-Za-z0-9][A-Za-z0-9_.-]+$/;
    my $c = "$root/state/containers/$name";
    mkdir $c or bad("コンテナの名前が重なる");
    add("$root/state/runs", join("\t", $name, $box, $limit, $memory, $ENV{DOCKER_HOST} // '', $image));
    $nth = nth_run($name);
    if (defined(my $message = conf('fail_start'))) {
        put("$c/done", "1");
        fail(125, $message);
    }

    pipe(my $out, my $in) or die $!;
    my $supervisor = fork // die $!;
    if (!$supervisor) {
        # $out は閉じない。client が切れても、道具を SIGPIPE で死なせない
        setsid();
        supervise($c, $box, $in, \%env, $tool, $limit, @args);
    }
    close $in;
    put("$c/pid", $supervisor);
    syswrite STDERR, "fake-client: 警告\n";
    my $crash = conf('crash', '');
    my $status;
    while (1) {
        if ($crash eq 'start' || $crash eq 'run' && -e "$c/started") {
            put("$root/state/down", "1");
            fail(1, $down);
        }
        my $ready = '';
        vec($ready, fileno($out), 1) = 1;
        if (select($ready, undef, undef, 0.02)) {
            my $n = sysread($out, my $bytes, 65536);
            if ($n) { syswrite STDOUT, $bytes; next }
            sleep 0.02;
        }
        fail(1, "fake-client: 接続が切れた") if conf('client_drops') && -e "$c/started";
        last if defined $status;
        $status = $? if waitpid($supervisor, WNOHANG) > 0;
    }
    exit(conf('client_exit') // ($status & 127 ? 128 + ($status & 127) : $status >> 8));
}

# コンテナの中（入口と道具）。
sub supervise {
    my ($c, $box, $in, $env, $image, $limit, @args) = @_;
    open(STDOUT, '>&', $in);
    open(STDERR, '>', '/dev/null');
    my $finish = sub { put("$c/done", "1"); POSIX::_exit($_[0]) };
    my $now = sub { int(time() * 1000) };
    sleep conf('start_delay_ms', 0) / 1000;
    if (conf('start_after_kill')) {
        for (my $i = 0; !-e "$c/kills"; $i++) { $finish->(1) if $i > 20 * 240; sleep 0.05 }
    }
    put("$box/started", 'at_ms=' . conf('started_at_ms', $now->()) . "\n") unless conf('skip_started');
    put("$c/started", "1");
    my $tool = fork // die $!;
    if (!$tool) {
        open(STDERR, '>', "$box/stderr");
        %ENV = (PATH => '/usr/bin:/bin', %$env);
        my $own = "$root/image/$image";
        exec { -e $own ? $own : "$root/image/tool" } $own, @args or POSIX::_exit(127);
    }
    my $timed_out = 0;
    if (conf('entry_limit')) {
        my $until = time() + $limit;
        while (waitpid($tool, WNOHANG) == 0) {
            if (!$timed_out && time() >= $until) { $timed_out = 1; kill 'KILL', tree($tool) }
            sleep 0.05;
        }
    } else { waitpid($tool, 0) }
    my $exit = $? & 127 ? 128 + ($? & 127) : $? >> 8;
    my $text = conf('finished', "at_ms={now}\nexit_code={exit}\noom_kill=0\ntimed_out=$timed_out\npeak_bytes=1048576\ncpu_ms=12\n");
    if ($text ne 'none') { put("$box/finished", fill($text, $now->(), $exit)) }
    sleep conf('linger_ms', 0) / 1000;
    $finish->($exit);
}

sub fill {
    my ($text, $now, $exit) = @_;
    $text =~ s/\{now\}/$now/g;
    $text =~ s/\{exit\}/$exit/g;
    return $text;
}

sub stop {
    bad("kill <名前> でない") unless @ARGV == 1;
    my $c = "$root/state/containers/$ARGV[0]";
    bad("起動していない名前を止めた") unless -d $c;
    $nth = nth_run($ARGV[0]);
    add("$c/kills", "x");
    my $mode = conf('kill', 'ok');
    if ($mode eq 'hang') { sleep 600; exit 1 }
    my $refused = "Error: container $ARGV[0] is not running";
    fail(1, $refused) if $mode eq 'never' || ($mode =~ /^fail:(\d+)$/ && (-s "$c/kills") / 2 <= $1);
    fail(1, $refused) if !-e "$c/started" || !-e "$c/pid" || -e "$c/done";
    my @pids = tree(slurp("$c/pid"));
    if (defined(my $text = conf('finished_on_kill'))) {
        my ($run) = grep { /^\Q$ARGV[0]\E\t/ } split /\n/, slurp("$root/state/runs");
        put((split /\t/, $run)[1] . '/finished', fill($text, int(time() * 1000), 137));
    }
    put("$c/done", "1");
    kill 'KILL', @pids;
    syswrite STDOUT, "$ARGV[0]\n";
    exit 0;
}

# テストの後始末。残ったコンテナを全て止める。
sub reap {
    for my $c (glob("'$root'/state/containers/*")) {
        next if -e "$c/done" || !-e "$c/pid";
        kill 'KILL', tree(slurp("$c/pid"));
    }
    exit 0;
}
