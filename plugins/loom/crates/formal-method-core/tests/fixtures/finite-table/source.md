# 合成の要求（#530 の例）

- REQ-1: 受付（Idle）で start を受けたら実行（Running）へ移る。
- REQ-2: Running で pause を受けたら一時停止（Paused）、Paused で resume を受けたら Running へ戻る。
- REQ-3: Running で finish を受け、入力 n が 1 以上なら完了（Done）へ移る。
- REQ-4: Running で finish を受け、入力 n が 0 なら Paused へ移る。
- REQ-5: Paused で hold を受けたら保留（Held）、Held で release を受けたら Running へ戻る。
- REQ-6: Done で start を受けてはならない。
- ASM-1: 入力 n は 0 以上 2 以下の整数とする。

`flawed/` は表の写し誤りを 3 つ持つ。REQ-4 の条件を `n >= 0` と写し（T4 と遷移先が競合する）、REQ-5 の hold を落とし（Held は許されるが到達できない）、REQ-6 に反する T7 を足した。`fixed/` は人が原文に合わせて直した表である。
