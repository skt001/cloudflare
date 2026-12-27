# cloudflare
cloudflare用worker詰め合わせ

Cloudflare Workerで動く小さなサービス群です。各フォルダが1つのWorkerで、
それぞれ単独でデプロイできます。管理機能を持つものは、公開Workerに
管理画面を持たせず、別の管理Workerに切り出しています。

| フォルダ | 内容 |
| --- | --- |
| [uploader](uploader/) | ファイルアップローダー（Web・JSON API・Python CLI） |
| [uploader-admin](uploader-admin/) | uploaderの管理画面 |
| [2ch1thread](2ch1thread/) | 1スレッド限定掲示板（HTML・dat・JSON API） |
| [2ch1thread-admin](2ch1thread-admin/) | 2ch1threadの管理画面 |
| [counter](counter/) | リクエスト数を記録しASCIIアートで表示するカウンター |
| [ai](ai/) | Workers AIをOpenAI Chat Completions風APIで呼ぶ中継Worker |
| [fakipedia](fakipedia/) | AIがその場で書く百科事典（aiへのservice bindingが必要） |
| [kizuna](kizuna/) | 絆板（2ch互換掲示板）のWorker移植 |
| [kizuna-admin](kizuna-admin/) | kizunaの管理画面 |
| [futaba](futaba/) | futaba.php（画像掲示板）のWorker移植 |
| [futaba-admin](futaba-admin/) | futabaの管理画面 |

各Workerの使い方は、それぞれのフォルダのREADMEを見てください。
