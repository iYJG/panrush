# 待确认文件（未纳入本次发布）

- `data/downloads/你要卖宝.mp3` — asset：位于非产物目录的资源，需确认是否为交付内容
- `data/state/tasks.json` — asset：位于非产物目录的资源，需确认是否为交付内容

确认后重新执行 prepare_release.py，对每个路径追加 `--allow <路径>`。
