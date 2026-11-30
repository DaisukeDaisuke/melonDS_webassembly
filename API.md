# melonDS WebAssembly API

実装: `web/api.js`, `web/engine.worker.js`, `web/script-service.js`, `web/packet-control.js`, `web/webmcp.js`。
変更日: 2026-09-28。既存の実インスタンスに作用するAPIであり、UIだけの疑似動作ではない。

## 1. 共通契約

ブラウザー内では `window.melonds`。WebMCPでは `melonds.<メソッド名>` として個別登録する。
`melonds.toolNames()` が実行中の全メソッド名を返す。
インスタンス操作には必ず `instanceId: 0..15` を指定する。CPU指定は `cpu: 'ARM9' | 'ARM7'`、既定ARM9。
アドレスは符号なし32bitの数値。JSONでは `33554432`、JavaScriptでは `0x02000000` と書ける。
引数はオブジェクト、戻り値はPromise。エラーはrejectする。WebMCPでは `isError` とメッセージを返す。
同一インスタンスの変更は順序化する。破棄・ロード・停止などは実処理の完了後にresolveする。
待機操作は入力やネットワーク応答を妨げない。

```js
const id = 0;
await melonds.pause({ instanceId: id });
const registers = await melonds.getRegisters({ instanceId: id, cpu: 'ARM9' });
console.log(registers);
```

ファイルを使う直接APIでは `file: File | Blob` を渡す。ローカルパス文字列は読めない。
WebMCPでは `fileBase64` にファイルのバイト列を指定する。大きいROMはUIのファイル選択を使うと転送量を減らせる。
ファイル選択はブラウザー内で処理され、公開サーバーへROM/BIOS/SAVをアップロードしない。

## 2. インスタンス・実行・ファイル

| API | 追加引数 / 内容 |
|---|---|
| `createInstance` | `instanceId?`。省略時は空きIDを割当。最大16。 |
| `listInstances` | 引数なし。存在するID一覧。 |
| `destroyInstance` | 指定IDの実行停止、コアと関連スクリプトの破棄完了を待つ。 |
| `status` | `loaded`, `paused`, `frames`, `romBytes`, `sharedRomInstances`, `system`。 |
| `pause`, `resume`, `reset` | 指定インスタンスの実行制御。 |
| `step`, `stepOver`, `smartStep` | `cpu?`。ステップ完了まで待つ。 |
| `runUntil` | `cpu?`, `address`, `timeoutMs?`。実行到達待ち。 |
| `loadRom` | `file`。指定IDにROMをロード。 |
| `loadRomMany` | `instanceIds: number[]`, `file`。同一ROMの読み取り専用実体を共有。対象IDは先に作成する。 |
| `loadSystemFile` | `kind: 'bios7'|'bios9'|'firmware'`, `file`。停止中の適用を推奨。 |
| `loadState` | `file`があればファイルを読込。なければ`slot:0..9`。DeSmuME DSTとネイティブStateに対応。 |
| `saveState` | `slot:0..9`。コアのスロットへ保存。 |
| `exportState` | `slot:0..9`。保存済みスロットをバイト列として返す。 |
| `importSave` | `file`。カートリッジのSAVを取込。ステートとは別。 |
| `exportSave` | SAVのバイト列を返す。 |
| `saveStateToBrowser`, `loadStateFromBrowser` | `name`, `slot?`。ブラウザー内の名前付きState。 |
| `saveSaveToBrowser`, `loadSaveFromBrowser` | ブラウザー内のSAV。インスタンスとROMごとの固定保存先を使い、`name`は指定しない。 |
| `listBrowserStates` | 現ROMに紐づく保存一覧。 |

BIOSツールは**ファイル名ではなくサイズ**で自動判定する。BIOS7=16KiB、BIOS9=4KiB、FW=128/256/512KiB。
「次回も使用」はこのオリジンのIndexedDBへ保存し、新規インスタンスに適用する。
`status.system` の `bios7/bios9/firmware` は外部ファイル適用、`nativeBios7/nativeBios9` はコアによる実機BIOS判定。
Stateの復元はStateに含まれるFW状態も戻す。別FWを適用したい場合はState読込の後に行う。

## 3. レジスタ・メモリ・デバッガ

| API | 追加引数 |
|---|---|
| `getRegisters` | `cpu?`。r0..r15/cpsr等。 |
| `setRegister` | `cpu?`, `register: 'r0'..'r15'|'cpsr'`, `value:uint32`。 |
| `readMemory` | `cpu?`, `address`, `length:1..4096`。バイト列。 |
| `writeMemory` | `cpu?`, `address`, `data:byte[]`。 |
| `memorySearch` | `cpu?`, `address?`, `length?`, `pattern:byte[]`, `limit?`。 |
| `memoryFreeze` | `cpu?`, `address`, `data:byte[]`。 |
| `listMemoryFreezes` | 凍結一覧。 |
| `removeMemoryFreeze` | `cpu?`, `address`。 |
| `disassemble` | `cpu?`, `address`, `count:1..256`, `thumb?`。実メモリから逆アセンブル。 |
| `addBreakpoint` | `cpu?`, `type`, `address?`, `length?`。IDを返す。 |
| `removeBreakpoint` | `id`。 |
| `listBreakpoints` | 対象インスタンスの両CPU分を返す。CPU絞込みは戻り値の`cpu`で行う。 |
| `callStack` | `cpu?`, `limit?`。実行履歴由来のレーン。空になったレーンは除去する。 |

UIのレジスタ欄は停止中だけ編集できる16進入力欄。実行中は読み取り専用。
APIでPC/CPSRを変える場合も停止してから実施する。

### ブレークポイントの種類

`execute`:命令実行、`read`:メモリ読取、`write`:メモリ書込、`access`:読取または書込。
これらには`address`が必要。範囲は`length`(既定1、最大4096)。
`dataAbort`, `prefetchAbort`, `undefinedInstruction` はCPU例外で停止し、アドレス指定は不要。
ARM9のData/Prefetch abortはコアの該当例外入口、未定義命令はARM/Thumbデコード経路に接続している。
停止は例外を無効化する意味ではない。再開すれば元の例外処理が続く。

```js
const access = await melonds.addBreakpoint({instanceId:0,cpu:'ARM7',type:'access',address:0x04000130,length:2});
const abort = await melonds.addBreakpoint({instanceId:0,cpu:'ARM9',type:'dataAbort'});
// 終了時
await melonds.removeBreakpoint({instanceId:0,id:access.id});
await melonds.removeBreakpoint({instanceId:0,id:abort.id});
```

## 4. 入力・フレーム・ログ

| API | 追加引数 / 内容 |
|---|---|
| `input` | `key`, `pressed:boolean`。A/B/X/Y/L/R/START/SELECT/UP/DOWN/LEFT/RIGHT。 |
| `touch` | `x:0..255`, `y:0..191`, `pressed:boolean`。 |
| `inputSequence` | `events:[{frame,mask}]`。フレーム指定の入力列。 |
| `repeatInput` | `key`または`keys`, `count`, `pressFrames`, `releaseFrames`。 |
| `stopInputSequence` | 予約入力を停止。 |
| `startInputRecording`, `stopInputRecording`, `getInputRecording` | 入力記録。 |
| `waitFrames` | `frames`, `timeoutMs?`。 |
| `waitMemory` | `cpu?`, `address`, `pattern`, `timeoutMs?`。 |
| `screenshot` | 上下画面のRGBAバイト列と寸法。 |
| `captureFrame`, `compareFrames` | 基準画面の保存と差分。`compareFrames`に`threshold?`。 |
| `localCommLog`, `wifiLog` | `limit?`。表示用ログ。読んだだけでは通信を変更しない。 |

`melonds.subscribe(event => {...})`は解除関数を返す。
主なイベントは `frame`, `audio`, `breakpoint`, `debug-stop`, `local-log`, `wifi-log`, `packet-pending`, `packet-error`, `instance-change`。
大量のフレーム/音声をコンソールへ毎回出力しない。

### 予約入力の待ち方

`inputSequence`と`repeatInput`は**予約が完了した時点**で`{instanceId,scheduled:イベント数}`を返す。入力列の再生完了を待つAPIではない。次の予約は前の予約を置き換えるため、連続した操作はフレーム待ちを挟む。

```js
// 右を27フレーム押し、18フレーム解放してからAを押す。
await melonds.resume({instanceId:0});
await melonds.repeatInput({instanceId:0,key:'RIGHT',count:1,pressFrames:27,releaseFrames:18});
await melonds.waitFrames({instanceId:0,frames:45});
await melonds.repeatInput({instanceId:0,key:'A',count:1,pressFrames:2,releaseFrames:18});
await melonds.waitFrames({instanceId:0,frames:20});
```

`repeatInput`は`count:1..50000`（既定60）、`pressFrames/releaseFrames:1..60000`（それぞれ既定2）。合計期間はuint32フレーム範囲内。
`inputSequence.events`は1..100000件の`{frame:uint32,mask:0..4095}`。`frame`は予約開始からのオフセットで昇順。`mask`は**0が押下、1が解放**の12bitマスク。bit0..11の順はA/B/SELECT/START/RIGHT/LEFT/UP/DOWN/R/L/X/Y。全解放は`0xfff`。最後に解放イベントを入れる。
`getInputRecording`は`{instanceId,events:[{frame,mask}],truncated}`、開始/停止は`{instanceId,recorded}`を返す。
`waitFrames`は1..1000000フレーム。コアが停止中なら進まないので、再開するか別操作で進める。

## 5. 通信の傍受・編集・コミット

Wi-Fi側はDSの仮想Ethernet/IPv4/TCP入力出力、LocalMP側は実コアのローカル通信パケット待ち行列に作用する。
`wifiLog/localCommLog`の表示データの変更とは異なる。既定では傍受は無効で元の経路へ流れる。

### setPacketInterceptor

```js
await melonds.setPacketInterceptor({
  instanceId:0, medium:'wifi', enabled:true, direction:'TX'
});
```

`medium`: `wifi`または`local`。Wi-Fiは`direction:'TX'|'RX'|'both'`、LocalMPは`TX`。
LocalMP受信を変更したい場合は送信元のTXを傍受し、配送先を指定する。
`enabled:false`で解除。保留中のパケットは既定でforward、`pendingAction:'drop'`なら破棄する。
傍受中のパケットは実送信されない。長く保留すればゲーム側の通信タイムアウトが起こり得る。

### pendingPackets / commitPacket

```js
const pending = await melonds.pendingPackets({instanceId:0,medium:'wifi'});
for (const packet of pending) {
  // packet.data はこの通信の実バイト列。必要な位置だけ編集する。
  await melonds.commitPacket({instanceId:0,packetId:packet.packetId,action:'forward',data:packet.data});
}
```

返却: `packetId`, `instanceId`, `medium`, `direction`, `data`, LocalMPでは`packetType`, `timestamp`, `destinationMask`。
`packetId`は不透明IDとして、そのまま渡す。別インスタンスのIDは使用不可。
`commitPacket`の`action`は`forward`/`drop`。データ省略なら元のバイト列、`data:byte[]`または`hex:string`で置換する。
同じパケットは一度だけコミットできる。完了後にPromiseがresolveする。
Wi-Fiフレームは14..2048bytes。フレームのチェックサムを変える編集では呼出側がIP/TCP等を整合させる。
TLS暗号化後の任意変更はTLS検証を通らない。HTTP本文を編集する用途は既存仮想サーバーのHTTPハンドラを使う。

LocalMPの任意引数: `destinationMask:0..65535`, `timestamp`(DS通信タイムスタンプ、非負の安全整数)。
通常パケット最大2376bytes（0x948）、replyは1024bytesまで。元のpacketTypeはcommit時に維持する。
Wi-Fiの任意引数: `destinationInstanceId:0..15`。指定すると元の仮想サーバーではなく、そのインスタンスへRX注入する。

### 配送ルールと注入

```js
// #0のLocalMP出力を#1と#2だけへ。
await melonds.setPacketRoutes({instanceId:0,medium:'local',destinationMask:(1<<1)|(1<<2)});
// 元の全接続先へ戻す。
await melonds.setPacketRoutes({instanceId:0,medium:'local',destinationMask:0xffff});
// #0のEthernet TXを#1のRXへ。MAC/IP/DHCPルーティングは呼出側の責務。
await melonds.setPacketRoutes({instanceId:0,medium:'wifi',destinationInstanceId:1});
await melonds.setPacketRoutes({instanceId:0,medium:'wifi',destinationInstanceId:null});
```

`injectNetworkFrame({instanceId,data})` はWi-Fi RXへEthernetフレーム注入。RX傍受有効時は保留対象になる。
`injectLocalPacket({instanceId,packetType,timestamp,destinationMask?,data? ,hex?})` はLocalMPの送信。
`packetType`下位16bit: regular=0, command=1, reply=2, ack=3。replyでは上位16bitにAID1..15を入れる。
注入は既存のLocalMP FIFOと通知機構を使い、別の通信エミュレーターを作らない。

### 常駐スクリプトを編集ハンドラにする

常駐スクリプトはMCP関数を公開できる。ネットワークのハンドラとしてその関数を指定する。
以下は受信した実パケットを加工せず返す基本形。`packet.hex`を必要な箇所だけ変更することで編集できる。

```js
await melonds.startPersistentScript({instanceId:0,name:'packet-editor',code:`
  let received = 0;
  return {mcps:[{
    name:'rewrite',
    description:'Edit an intercepted packet',
    handler:async packet => {
      received++;
      return {action:'forward',hex:packet.hex};
    }
  },{
    name:'stats',description:'Number of intercepted packets',
    handler:async () => ({received})
  }]};
`});
await melonds.setPacketInterceptor({
  instanceId:0,medium:'wifi',enabled:true,direction:'both',
  handler:{scriptName:'packet-editor',name:'rewrite'}
});
```

ハンドラ引数はパケットのメタデータと`hex`。戻り値`{action:'forward',hex?,destinationMask?,destinationInstanceId?,timestamp?}`で編集してコミット、`{action:'drop'}`で破棄、`{action:'hold'}`で保持。
ハンドラが失敗・タイムアウトした場合は`packet-error`を発行し、パケットを黙って書き換えず保持する。
ハンドラ呼出タイムアウトは3000ms。大量の個別バイトをRPCで往復するよりhexを一度で返す。

## 6. スクリプトとMCP

`runScript({instanceId,code})`:一回実行。
`startPersistentScript({instanceId,name,code,asyncMode?})`:起動完了待ち。
`stopPersistentScript`, `restartPersistentScript`: `instanceId,name`。
`listPersistentScripts({instanceId})`:一覧。
`callPersistentScriptMcp({instanceId,scriptName,name,params?,blocking?,timeoutMs?})`:公開関数の呼出。

常駐Workerには`mcp.call(name,params)`, `memory`, `print`, `printf`, `printhex`, `emu`等を渡す。
`mcp.call`のインスタンスはスクリプトの対象へ固定し、他インスタンスへの越境を認めない。
通常コマンドの戻り値は`{ok:true,value}`。`memory.readbyte/readword/readdword/getregister`は簡易値を返す。
`memory.registerread/write/exec/access(address,callback,{cpu?,length?})`で停止イベントへ接続できる。
`memory.registerexception('dataAbort'|'prefetchAbort'|'undefinedInstruction',callback,{cpu?})`で例外を監視する。
`emu.ontick`, `emu.onstateload`, `emu.onstatesave`はイベント登録。停止完了時はWorkerとBlob URLも破棄する。

`batch({instanceId,commands:[{name,args},...]})`は最大64コマンド。各`args`にも同じ`instanceId`を明記する。境界の検査は単発APIと共通。結果は順番どおりの配列で、途中で失敗した場合に先行する変更を巻き戻すトランザクションではない。

```js
const [registers, bytes] = await melonds.batch({instanceId:0,commands:[
  {name:'getRegisters',args:{instanceId:0,cpu:'ARM9'}},
  {name:'readMemory',args:{instanceId:0,cpu:'ARM9',address:0x02000000,length:16}}
]});
```
長時間操作には任意の一意`operationId`を付け、`operationStatus({instanceId,operationId})`で状態を見る。
`cancelOperation`はキャンセル可能な操作または未実行操作を対象にし、実際に完了した結果を返す。

## 7. 仮想WFC / DLC

```js
await melondsVirtualNetwork.registerDq9WfcFromSameOrigin({instanceId:0});
await melonds.setNetworkBackend({instanceId:0,backend:'virtual'});
```

`melondsVirtualNetwork.registerDq9Wfc`は`certificatePem/privateKeyPem/chainPem?`とDLC情報を明示指定できる。
標準経路は`server_with_chain.crt`と`server.key`を同一オリジンから読込み、証明書を順番通り送信する。
`setNetworkBackend({backend:'disabled'})`で切断。
DLCは`melondsFiles`/DLCファイルツールのブラウザー内ファイルから配信する。
`conntest`応答は仕様のraw HTTPレスポンスを保ち、通常HTTP整形を通さない。
### スクリプトから仮想APを作成
対象のDSインスタンスにファームウェアを読み込んでから呼び出す。APごとにSSID、BSSID（省略可）、チャネル、IPv4ネットワーク、UDP/TCPハンドラを指定できる。SSIDとkeyはUTF-8文字列、`Uint8Array`、`ArrayBuffer`、バイナリビュー（`DataView`など）、またはバイト配列を受け付ける。JavaScript側で長さ制限は設けない。SSIDは無線フレームの1バイト長フィールドに収まる0〜255バイトをコアで扱い、keyは可変長で保持する。`security` は `open`、`wep40`、`wep104` をコアに渡すが、現行コアのWEP暗号処理は未実装であり、WEP通信が成立することを保証しない。各インスタンスに最大7個のスクリプトAPを作成できる。
```js
const ap = await melondsVirtualNetwork.createAccessPoint({
  instanceId: 0,
  ssid: 'TestAP',
  security: 'open',
  key: '',
  channel: 6,
  network: { address: '192.168.0.200', clientAddress: '192.168.0.176', netmask: '255.255.255.0', dhcp: true },
  udp: { 486: async ({ data, address, port }) => data },
  tcp: { 8080: { onData: async (data, peer) => data } }
});
```
`data` は UDP データグラムまたは順序どおりに届く TCP ストリームの一部分を表す `Uint8Array`。TCPでメッセージ境界が必要な場合はハンドラで蓄積する。`address` / `port` は相手、`localAddress` / `localPort` はAP側。戻り値の `Uint8Array`、`ArrayBuffer`、バイナリビュー（`DataView` 等）の指定範囲をそのままアプリケーションペイロードとして送る。内容の解析・文字コード変換・アプリケーションプロトコルによる加工は行わない。UDP/IPヘッダー、チェックサム、IPフラグメント、TCPのシーケンス番号・ACK・セグメント分割などの通信処理はAP側が担当する。`undefined` または `null` で応答を省略する。UDPは `udp: { 486: { handlePacket: async packet => packet.data } }`、TCPは `tcp: { 8080: { handlePacket: async (data, peer) => data } }` でも登録できる（既存の関数形式・`onData` も引き続き使用可能）。TCPでは従来の `{ data, close }` 形式も使用できる。`network.dhcp: false` ではDS側に固定IPを設定する。DHCPが有効なとき、UDPポート67はDHCPが使う。
`await ap.sendUdp({address: '255.255.255.255', port: 486, data})` でAPから送信できる。`address` を省略すると `clientAddress` になり、ユニキャスト送信はAPがDSのMACを学習した後に使用できる。`await ap.close()` でAPを取り除く。スクリプトAPを開いている間の `.mel` 全体保存は、任意のハンドラを復元できないためエラーになる。

`sendUdp` が返す数値は、受信キューに入った最後のEthernetフレームのバイト数（ヘッダー込み）。Wi-FiログのRXはコアがフレームをキューから取り出した時点で記録される。RX傍受で保留された場合は `held: true` と `packetId` が返る。

### WebSocket経由でDSを外部のUDP/TCPサービスに接続

Windowsのコマンドプロンプトで `server\start.cmd` を実行する。Python 3.11以降が必要。第1引数は通信相手のIPv4アドレスで、コマンドが `server\.venv` を作成し、依存パッケージをインストールしてプロキシを起動する。

```cmd
server\start.cmd 192.168.0.13
```

既定で `127.0.0.1:8766` に待ち受け、PATHにある `cloudflared` でQuick Tunnelを起動する。`Public WSS` に、その起動回のトークン入りURLが表示される。ブラウザーの `proxy` にはそのURLを指定する。Ctrl+Cでプロキシとトンネルを終了する。既存のTLS終端を利用する場合は `--local-only` を指定し、元の `Origin` と `/ap/<token>` パスを保って転送する。GitHub Pages以外から使う場合は、エミュレーターを配信するオリジンを `--origin http://localhost:8000` のように追加する。

```js
const ap = await melondsVirtualNetwork.createAccessPoint({
  instanceId: 0,
  ssid: 'ProxyAP',
  proxy: 'wss://proxy.example.com/ap/<token>',
});
```

プロキシモードでは `security: 'open'` を使うか、`security` を省略する。`key` を指定した場合や、暗号化を指定した場合はWebSocketに接続する前にエラーになる。

DSを `ProxyAP` に接続すると、APに届いたDSのIPv4 UDP/TCPが転送される。例えばDSが `10.0.0.1:8080` にTCP接続すると、Pythonは第1引数のIPのポート8080へ接続する。UDPの `255.255.255.255` 宛ては、同じブロードキャストアドレスと宛先ポートでOSから送る。UDPの返信先にはOSが割り当てた送信元IP・ポートを使う。プロキシはその返信をOSから受信し、AP経由でDSに返す。TCPは双方向のストリームとして接続を維持する。

UDPデータグラムとTCPストリームのペイロードはバイト列のまま転送される。Pythonの転送ログにはUDP/TCP、送信元と宛先のIP・ポート、転送したバイト数が出る。DHCPはAP内で処理し、明示的な `udp` / `tcp` ハンドラがあるポートでは通常どおりそのハンドラを使う。宛先を名前で指定する場合、DSのDNS問い合わせも転送先のUDP/TCPポート53へ届く。 `ap.close()` でWebSocketと関連するOSソケットを閉じる。

プロキシAPがあるインスタンスのステートを読み込むときは、実行中の場合だけ先にポーズする。WebSocketの `RESET` で旧ソケットを閉じてからステートを読み込み、元が実行中だった場合だけ再開する。`.mel` の読み込みでは、置き換えるインスタンスごとに実行状態を確認し、実行中のものをポーズしてから全プロキシAPをリセットする。ロード先はROM装着時点から停止状態で、ワークスペースの復元後に保存時点で実行中だったインスタンスだけを再開する。両端が `melonds-ap-v5` に対応している場合、Wi-FiパネルにもPythonと同じ送信元・宛先・ペイロードのバイト数が表示される。従来の `melonds-ap-v4` 接続も利用できる。

### 外部から開始する UDP（固定ポート）
Python の起動時にローカル IPv4 と UDP ポートを指定する。複数の `--udp-listen` を指定可能。WebSocket の待ち受けとは独立する。

```cmd
python server/proxy.py 192.168.0.13 --listen 127.0.0.1 --port 4542 --udp-listen 127.0.0.1:58881
```

```js
const setup = await melondsVirtualNetwork.createAccessPoint({
  instanceId: 0, ssid: '******', bssid: '02:f0:77:77:77:79',
  network: { address: '192.168.0.200', clientAddress: '192.168.0.176', dhcp: false },
  proxy: 'wss://YOUR.trycloudflare.com/ap/TOKEN', // 起動時に表示された Public WSS
});
```

プロキシは起動時に指定されたUDPソケットを開く。AP 作成時に SSID、BSSID、インスタンス番号、AP/DSの仮想IPを送り、プロキシが実際に登録した固定ポートを `ap.proxyUdpPorts` で確認できる。省略時は未使用の待ち受けポートを自動登録する。`proxyUdpPorts: [58881]` で対象を限定でき、`[]` で自動登録を無効化できる。v4 の相手では明示指定を使う。外部サービスはプロキシの待ち受け IP:58881 に送信する。AP 登録前に受け取ったUDPもバッファから配送する。MAC 未学習時は Ethernet ブロードキャストで送信し、IPv4 の宛先は `clientAddress` とする。DS からの返信は固定ソケットから元の受信元へ送信する。固定ポートを同じ OS の同じ IP:port に別プロセスと重複 bind しない。`--udp-listen 225.225.225.225:58881` でマルチキャストグループにも参加できる（OSの既定インターフェース）。DS 発のマルチキャスト宛先はそのまま送信する。複数IPの同一ポートに対する区別不能な返信は、誤ったIPから送信せず当該返信だけ拒否する。

元のらくらく無線スタートの Python 版は `server/rakuraku_wireless_start.py`。外部アプリとプロキシを同一 PC で起動する場合は、別のローカル IP に同じポートを bind する。

```cmd
python -m pip install cryptography
python server/rakuraku_wireless_start.py --listen 192.168.0.13 --proxy-ip 127.0.0.1 --ds-mac AA:BB:CC:DD:EE:FF
```

`--ds-mac` はエミュレートされた DS の実際の MAC に置換する（UDP ペイロードだけでは MAC を取得できない）。AP の既定 MAC は上記 setup AP と同じ。外部 Python は 750 ms ごとに最大 18 回 Hello を送り、Type 2〜6 を処理する。DS が設定 AP に接続するタイミングで起動する。公開例の JS も `globalThis.rakurakuWirelessStartConfig = { proxy: 'wss://YOUR.trycloudflare.com/ap/TOKEN' }` を設定してから実行すると、JS 内部のペアリングではなく Python に転送する。

GitHub Pages の既定許可 Origin は `https://daisukedaisuke.github.io`。別の Pages オリジンは `--origin https://example.github.io` を追加する。Origin を送信しないネイティブクライアントに限り必要なら `--allow-no-origin` を明示する。URL トークン認証は維持する。WebSocket は通常の CORS preflight を行わない。

## 8. 全体保存 .mel

`await melondsWorkspace.export()` → Blob。
`await melondsWorkspace.import(file)` →復元完了。
UIの「全体保存 .mel」から同じ経路を呼ぶ。ROMをハッシュ単位で一度だけ同梱し、通常のコアStateとは別ファイル。
全インスタンス、10スロット、BIOS/FW、停止状態、入力、画面、デバッガ、LocalMP/AP/NetDriver待ち行列、TCP/SSL接続状態、傍受パケット、DLC、配置、ログを同梱する。
命令途中で停止中の場合は既存Stateのフレーム境界へ進めてcheckpointを作るため、保存時にフレーム番号が1進む場合がある。メタデータは保存した実フレームに合わせる。
常駐スクリプトはソース/name/対象を復元するが、任意JS Workerの実行中スタックは復元できないため停止状態にする。
ユーザー定義の通信closureにsnapshot機能がない場合は、黙って除外せず保存を拒否する。
作業中の旧v1/v2 .melと現v3の通信FIFO構造は異なる。旧形式は復元を始める前に拒否する。

## 9. UI設定と公開構成

言語はヘッダーの日本語/English切替。UI要素IDとdata-i18nに対応する文言だけ差し替え、ゲームデータやスクリプトを翻訳しない。
ツール一覧の「…」では項目をドラッグして並べ替え、順序をlocalStorageへ保存する。一覧配置の各パネル右端は横幅変更ハンドルで、1〜4列の幅へ広げられる（狭い画面では表示可能な列数まで）。ドラッグ中はカーソル形状を変更する。
公開物の本体は`loader.js`, `main.js`, `melonds.wasm`。CSS/HTMLとWFC証明書は別リソース。
Service Workerはmain.js/wasmの取得を実行中メモリーだけで共有し、CacheStorageには保存しない。
ビルド内容の識別子が変わるとWorkerを更新する。強制再読み込みでも分離ヘッダーが有効なら起動を待ち続けない。

## 10. DST移行時のBIOS不一致

DeSmuME DSTのMMU領域に含まれる16KiBの`M7BI`と、ロード直前に使用しているARM7 BIOSをバイト比較する。不一致があればエミュレーター内に赤色警告を表示する。
`status({instanceId}).stateWarning`と`state-warning`イベントでも取得できる。

```js
const status = await melonds.status({instanceId:0});
// 不一致時の形。具体的な数はロードしたファイルにより変わる。
// status.stateWarning = {
//   type:'dst-bios-mismatch', cpu:'ARM7', differences:<異なるバイト数>,
//   bytes:16384, hle:<DeSmuME HLEプレースホルダーかどうか>
// }
```

警告はロード失敗ではない。HLEプレースホルダーは現在の有効なBIOSを維持し、実体BIOSの場合はDSTに含まれるBIOSを適用する。この違いを警告で可視化する。
比較用のBIOSがファイル内にない場合やネイティブStateの場合は、この比較結果を返さない。**警告がないことはARM9 BIOSまで一致した証明ではない。**
`.mel`では比較時の警告内容も画面状態とともに復元する。
