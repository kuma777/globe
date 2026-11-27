// 地球儀アプリ用の小さなサーバー（依存パッケージなし / Node 18+）
// - public/ の静的ファイルを配信
// - 航空機・天気・ニュースを外部APIから定期取得してキャッシュし、/api/* で返す
//   （ブラウザ側のCORS回避と、APIの呼び出し回数節約のため）

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const os = require('os');

const PORT = Number(process.env.PORT) || 8080;
// 旧 URL（www3.nhk.or.jp）は 2026 年 8 月で更新が止まったので、現行のフィードを使う
const NEWS_RSS = process.env.NEWS_RSS || 'https://www.nhk.or.jp/rss/news/cat0.xml';
const OPENSKY_CLIENT_ID = process.env.OPENSKY_CLIENT_ID || '';
const OPENSKY_CLIENT_SECRET = process.env.OPENSKY_CLIENT_SECRET || '';

// OpenSky の無料枠: 匿名は 400 クレジット/日、全世界取得は 1 回 4 クレジット。
// 匿名なら 15 分間隔（96 回/日）、アカウント（4000 クレジット/日）なら 2 分間隔。
const PLANES_INTERVAL = (OPENSKY_CLIENT_ID ? 2 : 15) * 60 * 1000;
const WEATHER_INTERVAL = 15 * 60 * 1000;
const NEWS_INTERVAL = 5 * 60 * 1000;

// 地球儀に表示する都市 [名前, 緯度, 経度]
const CITIES = [
  ['東京', 35.68, 139.76], ['札幌', 43.06, 141.35], ['大阪', 34.69, 135.50], ['那覇', 26.21, 127.68],
  ['ソウル', 37.57, 126.98], ['北京', 39.90, 116.40], ['上海', 31.23, 121.47], ['香港', 22.32, 114.17],
  ['バンコク', 13.76, 100.50], ['シンガポール', 1.35, 103.82], ['ジャカルタ', -6.21, 106.85], ['デリー', 28.61, 77.21],
  ['ドバイ', 25.20, 55.27], ['モスクワ', 55.76, 37.62], ['イスタンブール', 41.01, 28.98], ['カイロ', 30.04, 31.24],
  ['ナイロビ', -1.29, 36.82], ['ヨハネスブルグ', -26.20, 28.05], ['ロンドン', 51.51, -0.13], ['パリ', 48.86, 2.35],
  ['ベルリン', 52.52, 13.40], ['マドリード', 40.42, -3.70], ['ニューヨーク', 40.71, -74.01], ['シカゴ', 41.88, -87.63],
  ['ロサンゼルス', 34.05, -118.24], ['メキシコシティ', 19.43, -99.13], ['ホノルル', 21.31, -157.86], ['アンカレッジ', 61.22, -149.90],
  ['サンパウロ', -23.55, -46.63], ['ブエノスアイレス', -34.60, -58.38], ['リマ', -12.05, -77.04], ['シドニー', -33.87, 151.21],
  ['パース', -31.95, 115.86], ['オークランド', -36.85, 174.76],
];

const cache = {
  planes: { time: 0, states: [] },
  weather: { time: 0, cities: [] },
  news: { time: 0, items: [] },
};

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}

// ---- 航空機（OpenSky Network） ----
let openskyToken = null;
let openskyTokenExpires = 0;

async function getOpenskyToken() {
  if (openskyToken && Date.now() < openskyTokenExpires - 60000) return openskyToken;
  const res = await fetch('https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: OPENSKY_CLIENT_ID,
      client_secret: OPENSKY_CLIENT_SECRET,
    }),
  });
  if (!res.ok) throw new Error('OpenSky token ' + res.status);
  const json = await res.json();
  openskyToken = json.access_token;
  openskyTokenExpires = Date.now() + json.expires_in * 1000;
  return openskyToken;
}

async function updatePlanes() {
  const headers = {};
  if (OPENSKY_CLIENT_ID) headers.Authorization = 'Bearer ' + (await getOpenskyToken());
  const res = await fetch('https://opensky-network.org/api/states/all', { headers });
  if (!res.ok) throw new Error('OpenSky ' + res.status);
  const json = await res.json();
  // 送信量を減らすため、飛行中の機体だけを [経度, 緯度, 進行方向, 速度m/s, 位置時刻] に圧縮
  const states = [];
  for (const s of json.states || []) {
    const lon = s[5], lat = s[6], onGround = s[8], velocity = s[9], track = s[10], t = s[3];
    if (onGround || lon == null || lat == null) continue;
    states.push([
      Math.round(lon * 1000) / 1000,
      Math.round(lat * 1000) / 1000,
      Math.round(track || 0),
      Math.round(velocity || 0),
      t || json.time,
    ]);
  }
  cache.planes = { time: json.time * 1000, states };
  log('planes', states.length);
}

// ---- 天気（Open-Meteo） ----
async function updateWeather() {
  const url = 'https://api.open-meteo.com/v1/forecast'
    + '?latitude=' + CITIES.map(c => c[1]).join(',')
    + '&longitude=' + CITIES.map(c => c[2]).join(',')
    + '&current=temperature_2m,weather_code';
  const res = await fetch(url);
  if (!res.ok) throw new Error('Open-Meteo ' + res.status);
  const json = await res.json();
  const list = Array.isArray(json) ? json : [json];
  cache.weather = {
    time: Date.now(),
    cities: CITIES.map((c, i) => ({
      name: c[0], lat: c[1], lon: c[2],
      temp: list[i] ? Math.round(list[i].current.temperature_2m) : null,
      code: list[i] ? list[i].current.weather_code : null,
    })),
  };
  log('weather', cache.weather.cities.length);
}

// ---- ニュース（RSS の見出しのみ） ----
function decodeXml(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
    .trim();
}

async function updateNews() {
  const res = await fetch(NEWS_RSS);
  if (!res.ok) throw new Error('RSS ' + res.status);
  const xml = await res.text();
  const items = [];
  const re = /<item[\s>][\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<\/item>/g;
  let m;
  while ((m = re.exec(xml)) && items.length < 15) items.push(decodeXml(m[1]));
  cache.news = { time: Date.now(), items };
  log('news', items.length);

  // フィードが更新されなくなっていたら気付けるよう、最新記事が 2 日以上前なら警告する
  const dates = [];
  const dateRe = /<pubDate>([\s\S]*?)<\/pubDate>/g;
  while ((m = dateRe.exec(xml))) dates.push(Date.parse(decodeXml(m[1])));
  const newest = Math.max.apply(null, dates.filter(d => !isNaN(d)));
  if (isFinite(newest) && Date.now() - newest > 2 * 86400000) {
    log('news warning: newest item is from ' + new Date(newest).toISOString() + ' (feed may be stale)');
  }
}

function schedule(name, fn, interval) {
  const run = () => fn().catch(err => log(name, 'error:', err.message));
  run();
  setInterval(run, interval);
}

// ---- HTTP ----
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function send(req, res, status, type, body) {
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache' };
  if (body.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    body = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(status, headers);
  res.end(body);
}

const publicDir = path.join(__dirname, 'public');

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const api = url.pathname.match(/^\/api\/(planes|weather|news)$/);
  if (api) {
    return send(req, res, 200, MIME['.json'], Buffer.from(JSON.stringify(cache[api[1]])));
  }
  const file = path.normalize(path.join(publicDir, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(publicDir)) return send(req, res, 403, 'text/plain', Buffer.from('Forbidden'));
  fs.readFile(file, (err, data) => {
    if (err) return send(req, res, 404, 'text/plain', Buffer.from('Not found'));
    send(req, res, 200, MIME[path.extname(file)] || 'application/octet-stream', data);
  });
}).listen(PORT, '0.0.0.0', () => {
  log('listening on port ' + PORT);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list) {
      if (a.family === 'IPv4' && !a.internal) log('  http://' + a.address + ':' + PORT + '/');
    }
  }
  log('planes interval: ' + PLANES_INTERVAL / 60000 + ' min' + (OPENSKY_CLIENT_ID ? ' (OpenSky account)' : ' (anonymous)'));
});

schedule('planes', updatePlanes, PLANES_INTERVAL);
schedule('weather', updateWeather, WEATHER_INTERVAL);
schedule('news', updateNews, NEWS_INTERVAL);
