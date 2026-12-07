# 導入手順書（Claude Code が読んで実行するためのもの）

この手順書は、Claude Code（あなた）が読み、利用者と一緒に上から順に進めるためのものです。利用者は Mac を使う初心者です。

## 進め方の決まり

- 各ステップの前に、何をするかを2〜3文で説明し、利用者の「OK」をもらってから実行する。
- 既にある設定ファイルは、先に中身を読み、消さずに追記する。変える前と後の違いを見せる。
- 削除、送信、`sudo` はしない。

## ステップ 1：置き場所

1. `~/claude-shared` がなければ、`git clone https://github.com/atsu-mada/claude-shared ~/claude-shared` で取ってくる（既にあれば `git -C ~/claude-shared pull`）。別の場所に置く場合は、以下のパスを読み替える。
2. `python3 --version` が 3.11 以上か確かめる。未満なら利用者に伝えて止まる。

## ステップ 2：作業状況の帯

1. `~/.claude/settings.json` を読む（なければ `{}` として新しく作る）。
2. `env` の `CLAUDE_CODE_PLUGIN_DIRS` に `~/claude-shared/mods/work-status-band` を加える。既に値があれば、`:` でつないで後ろに足す。
3. `python3 -m json.tool ~/.claude/settings.json` で正しい JSON か確かめる。
4. アプリを再起動すると、新しいセッションの入力欄の上に帯が出る、と伝える。

## ステップ 3：サブエージェントの安全フック

1. `~/.claude/settings.json` の `hooks.PreToolUse` に、次の1件を追記する（既にある項目は残す）。

   ```json
   {
     "matcher": "Bash",
     "hooks": [
       { "type": "command", "command": "python3 -I ~/claude-shared/hooks/subagent_bash_guard.py", "timeout": 10 }
     ]
   }
   ```

2. もう一度 JSON を確かめ、新しいセッションから効く、と伝える。

## ステップ 4：まとめ

入れたもの、変えたファイル、外したいときの戻し方（追記した行を消す）を3行で伝える。
