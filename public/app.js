// 軽量地球儀：通常は WebGL を使わず 2D Canvas の正射図法で描く（?mode=3d のときだけ globe3d.js の WebGL 版）。
// 古い Chromecast でも動くよう、フレームレートを抑え、構文も古めのブラウザに合わせている
// （オプショナルチェーン ?. や ?? は使わない）。
//
// URL パラメータで調整できる:
//   ?fps=12      描画フレームレート
//   ?speed=1.5   自転速度（度/秒）
//   ?planes=5000 表示する航空機の上限
//   ?scale=1     描画解像度の倍率（0.75 などにすると軽くなる）
//   ?tilt=20     中心の緯度（北半球を見やすく傾ける）
//   ?lon=140     起動時に正面に来る経度
//   ?debug=1     描画時間を表示
//   ?news=0      ニュースティッカーを出さない（公開配信用）
//   ?mode=3d     衛星写真の 3D 地球にする（WebGL2 が必要。古い Chromecast では使わない）
(function () {
  'use strict';

  var params = new URLSearchParams(location.search);
  function num(name, def) {
    var v = parseFloat(params.get(name));
    return isNaN(v) ? def : v;
  }
  var FPS = num('fps', 12);
  var SPEED = num('speed', 1.5);
  var MAX_PLANES = num('planes', 5000);
  var SCALE = num('scale', 1);
  var TILT = num('tilt', 20);
  var DEBUG = params.get('debug') === '1';
  var NEWS = params.get('news') !== '0';
  var MODE3D = params.get('mode') === '3d';

  var RAD = Math.PI / 180;

  var bg = document.getElementById('bg');
  var bgCtx = bg.getContext('2d');
  var canvas = document.getElementById('globe');
  var ctx = canvas.getContext('2d');

  // 3D モードでは地球本体を WebGL のキャンバスに描き、航空機・都市はこれまでどおり上の 2D キャンバスに描く。
  // 画像の読み込みが終わるまで（または WebGL2 が使えない環境では）2D の地球を表示する。
  var earthCanvas = document.getElementById('earth');
  var earth3d = MODE3D && window.Globe3D ? Globe3D.create(earthCanvas) : null;
  // 使わないキャンバスも重ね合わせの対象になるので、2D 表示では非表示にしておく
  if (!earth3d) earthCanvas.style.display = 'none';

  var W, H, cx, cy, R;
  var land = null;
  var graticule = null;

  // 起動時は日本付近が正面に来るようにする
  var startLon = num('lon', 140);
  var startTime = Date.now();
  var centerLon = startLon;

  // ---- レイアウト ----
  function resize() {
    var sw = Math.round(window.innerWidth * SCALE);
    var sh = Math.round(window.innerHeight * SCALE);
    // 右側のパネル（約25%）と下のニュース帯を避けて配置
    var areaW = sw * 0.72;
    var areaH = sh * 0.88;
    var gx = areaW / 2 + sw * 0.02;
    var gy = areaH / 2 + sh * 0.01;
    R = Math.min(areaW, areaH) * 0.46;

    // キャンバスは画面全体ではなく、地球（大気の光と右側の都市名を含む）を囲む範囲だけにする。
    // 毎フレーム描き直して画面に転送する面積が半分ほどになり、古い端末でもニュースのスクロールなどに余裕ができる
    var left = Math.max(0, Math.floor(gx - R * 1.15));
    var top = Math.max(0, Math.floor(gy - R * 1.15));
    var right = Math.min(sw, Math.ceil(gx + R * 1.35));
    var bottom = Math.min(sh, Math.ceil(gy + R * 1.15));
    W = right - left;
    H = bottom - top;
    cx = gx - left;
    cy = gy - top;
    [bg, canvas, earthCanvas].forEach(function (c) {
      c.width = W;
      c.height = H;
      c.style.left = left / SCALE + 'px';
      c.style.top = top / SCALE + 'px';
      c.style.width = W / SCALE + 'px';
      c.style.height = H / SCALE + 'px';
    });
    if (earth3d) earth3d.resize(W, H, cx, cy, R);
    drawBackground();
    tickerRestart();
  }

  // 回転しない部分（海・大気の光）は別キャンバスに一度だけ描く
  function drawBackground() {
    bgCtx.clearRect(0, 0, W, H);
    var glow = bgCtx.createRadialGradient(cx, cy, R * 0.95, cx, cy, R * 1.12);
    glow.addColorStop(0, 'rgba(80,150,255,0.35)');
    glow.addColorStop(1, 'rgba(80,150,255,0)');
    bgCtx.fillStyle = glow;
    bgCtx.fillRect(cx - R * 1.2, cy - R * 1.2, R * 2.4, R * 2.4);

    var ocean = bgCtx.createRadialGradient(cx - R * 0.3, cy - R * 0.3, R * 0.1, cx, cy, R);
    ocean.addColorStop(0, '#1b4a7a');
    ocean.addColorStop(1, '#0a2242');
    bgCtx.fillStyle = ocean;
    bgCtx.beginPath();
    bgCtx.arc(cx, cy, R, 0, Math.PI * 2);
    bgCtx.fill();
  }

  // ---- 正射図法（自前実装） ----
  // d3 の汎用パイプラインは古い端末には重いので、座標を単位ベクトルにしておき
  // 毎フレームは回転（掛け算6回）だけで投影する。地平線（球の縁）での切り取りも自前で行う。

  // 視点: 中心経度 lam0、中心緯度 TILT
  var vCl = 1, vSl = 0, vCp = 1, vSp = 0;
  function setView(lonDeg, latDeg) {
    vCl = Math.cos(lonDeg * RAD); vSl = Math.sin(lonDeg * RAD);
    vCp = Math.cos(latDeg * RAD); vSp = Math.sin(latDeg * RAD);
  }

  // [経度, 緯度] の配列 → 単位ベクトルの Float32Array（GeoJSON の閉じ点は除く）
  function toVectors(coords, isRing) {
    var n = coords.length - (isRing ? 1 : 0);
    var v = new Float32Array(n * 3);
    for (var i = 0; i < n; i++) {
      var lam = coords[i][0] * RAD, phi = coords[i][1] * RAD, cphi = Math.cos(phi);
      v[i * 3] = cphi * Math.cos(lam);
      v[i * 3 + 1] = cphi * Math.sin(lam);
      v[i * 3 + 2] = Math.sin(phi);
    }
    return v;
  }

  // GeoJSON → ポリゴン（リングの配列）の配列
  function toPolygons(geojson) {
    var out = [];
    var geoms = geojson.type === 'FeatureCollection'
      ? geojson.features.map(function (f) { return f.geometry; })
      : [geojson.type === 'Feature' ? geojson.geometry : geojson];
    geoms.forEach(function (g) {
      var polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
      polys.forEach(function (rings) {
        out.push(rings.map(function (r) { return toVectors(r, true); }));
      });
    });
    return out;
  }

  // 回転後の座標を入れる作業用バッファ（X:右, Y:上, Z:手前）
  var bufX = new Float32Array(4096), bufY = new Float32Array(4096), bufZ = new Float32Array(4096);
  function transform(v) {
    var n = v.length / 3;
    if (n > bufX.length) {
      bufX = new Float32Array(n); bufY = new Float32Array(n); bufZ = new Float32Array(n);
    }
    for (var i = 0; i < n; i++) {
      var a = v[i * 3], b = v[i * 3 + 1], c = v[i * 3 + 2];
      var u = a * vCl + b * vSl;
      bufX[i] = b * vCl - a * vSl;
      bufY[i] = vCp * c - vSp * u;
      bufZ[i] = vSp * c + vCp * u;
    }
    return n;
  }

  // 線分 j→i が地平線と交わる点（球の縁上）
  function horizonPoint(j, i) {
    var t = bufZ[j] / (bufZ[j] - bufZ[i]);
    var x = bufX[j] + t * (bufX[i] - bufX[j]);
    var y = bufY[j] + t * (bufY[i] - bufY[j]);
    var len = Math.sqrt(x * x + y * y) || 1;
    x /= len; y /= len;
    return { x: cx + R * x, y: cy - R * y, a: Math.atan2(y, x) };
  }

  var TAU = Math.PI * 2;

  // ポリゴンを現在のパスに追加する。
  // 地平線をまたぐリングは見えている区間ごとに切り出し、出口から次の入口まで球の縁に沿ってつなぐ。
  // （d3 と同じく、リングは進行方向の右側が内側という向きを前提にしている）
  function addPolygons(polys) {
    for (var p = 0; p < polys.length; p++) {
      var pieces = [];
      var rings = polys[p];
      for (var r = 0; r < rings.length; r++) {
        var n = transform(rings[r]);
        var h = -1;
        for (var i = 0; i < n; i++) if (bufZ[i] <= 0) { h = i; break; }
        if (h < 0) {
          ctx.moveTo(cx + R * bufX[0], cy - R * bufY[0]);
          for (i = 1; i < n; i++) ctx.lineTo(cx + R * bufX[i], cy - R * bufY[i]);
          ctx.closePath();
          continue;
        }
        var cur = null;
        for (var k = 1; k <= n; k++) {
          i = (h + k) % n;
          var j = (h + k - 1) % n;
          var visI = bufZ[i] > 0, visJ = bufZ[j] > 0;
          if (visI && !visJ) {
            var e = horizonPoint(j, i);
            cur = { pts: [e.x, e.y, cx + R * bufX[i], cy - R * bufY[i]], a0: e.a, a1: 0, used: false };
          } else if (visI) {
            cur.pts.push(cx + R * bufX[i], cy - R * bufY[i]);
          } else if (visJ) {
            var x = horizonPoint(j, i);
            cur.pts.push(x.x, x.y);
            cur.a1 = x.a;
            pieces.push(cur);
            cur = null;
          }
        }
      }
      for (var s = 0; s < pieces.length; s++) {
        if (pieces[s].used) continue;
        var pc = pieces[s];
        ctx.moveTo(pc.pts[0], pc.pts[1]);
        for (var guard = 0; guard <= pieces.length; guard++) {
          pc.used = true;
          for (var m = 2; m < pc.pts.length; m += 2) ctx.lineTo(pc.pts[m], pc.pts[m + 1]);
          // 出口から時計回りに見て最初の入口へ
          var best = null, bestD = Infinity;
          for (var q = 0; q < pieces.length; q++) {
            if (pieces[q].used && q !== s) continue;
            var d = ((pc.a1 - pieces[q].a0) % TAU + TAU) % TAU;
            if (d < bestD) { bestD = d; best = pieces[q]; }
          }
          ctx.arc(cx, cy, R, -pc.a1, -pc.a1 + bestD, false);
          if (best === pieces[s]) break;
          pc = best;
        }
        ctx.closePath();
      }
    }
  }

  // 線（経緯線）を現在のパスに追加。見えない部分は描かない
  function addLines(lines) {
    for (var l = 0; l < lines.length; l++) {
      var n = transform(lines[l]);
      var pen = false;
      for (var i = 0; i < n; i++) {
        if (bufZ[i] > 0) {
          var x = cx + R * bufX[i], y = cy - R * bufY[i];
          if (pen) ctx.lineTo(x, y); else ctx.moveTo(x, y);
          pen = true;
        } else {
          pen = false;
        }
      }
    }
  }

  function buildGraticule() {
    var lines = [], lon, lat, pts;
    for (lon = -180; lon < 180; lon += 15) {
      pts = [];
      for (lat = -80; lat <= 80; lat += 4) pts.push([lon, lat]);
      lines.push(toVectors(pts, false));
    }
    for (lat = -75; lat <= 75; lat += 15) {
      pts = [];
      for (lon = -180; lon <= 180; lon += 4) pts.push([lon, lat]);
      lines.push(toVectors(pts, false));
    }
    return lines;
  }

  // ---- 太陽の位置（昼夜の境界） ----
  var nightCircles = [];
  var sun = { lon: 0, lat: 0 };

  function updateSun() {
    var d = Date.now() / 86400000 - 10957.5; // J2000.0 からの日数
    var g = (357.529 + 0.98560028 * d) * RAD;
    var q = 280.459 + 0.98564736 * d;
    var L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD;
    var e = (23.439 - 0.00000036 * d) * RAD;
    var ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)) / RAD;
    var dec = Math.asin(Math.sin(e) * Math.sin(L)) / RAD;
    var gmst = (18.697374558 + 24.06570982441908 * d) % 24;
    var lon = ra - gmst * 15;
    lon = ((lon + 540) % 360) - 180;
    sun = { lon: lon, lat: dec };

    // 夜側を3段階で暗くする（境界付近が薄明になる）
    var anti = [lon > 0 ? lon - 180 : lon + 180, -dec];
    nightCircles = [90, 84, 78].map(function (r) {
      return toPolygons(d3.geoCircle().center(anti).radius(r).precision(3)());
    });
  }

  function isNight(lon, lat) {
    var a = lat * RAD, b = sun.lat * RAD;
    var cosd = Math.sin(a) * Math.sin(b) + Math.cos(a) * Math.cos(b) * Math.cos((lon - sun.lon) * RAD);
    return cosd < 0;
  }

  // ---- 天気アイコン（起動時に小さなキャンバスへ描いておく） ----
  var ICON = 48;
  var icons = {};

  function makeIcon(drawFn) {
    var c = document.createElement('canvas');
    c.width = c.height = ICON;
    var g = c.getContext('2d');
    g.scale(ICON / 32, ICON / 32);
    drawFn(g);
    return c;
  }
  function sunShape(g, x, y, r) {
    g.strokeStyle = g.fillStyle = '#ffcc33';
    g.lineWidth = 2;
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4;
      g.beginPath();
      g.moveTo(x + Math.cos(a) * r * 1.4, y + Math.sin(a) * r * 1.4);
      g.lineTo(x + Math.cos(a) * r * 1.9, y + Math.sin(a) * r * 1.9);
      g.stroke();
    }
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }
  function moonShape(g, x, y, r) {
    g.fillStyle = '#f2e6b3';
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
    g.globalCompositeOperation = 'destination-out';
    g.beginPath();
    g.arc(x + r * 0.5, y - r * 0.35, r * 0.85, 0, Math.PI * 2);
    g.fill();
    g.globalCompositeOperation = 'source-over';
  }
  function cloudShape(g, color) {
    g.fillStyle = color;
    g.beginPath();
    g.arc(11, 19, 6, 0, Math.PI * 2);
    g.arc(17, 15, 7.5, 0, Math.PI * 2);
    g.arc(23, 19, 5.5, 0, Math.PI * 2);
    g.fill();
    g.fillRect(11, 19, 12, 5.5);
  }
  function drops(g, color, snow) {
    g.strokeStyle = g.fillStyle = color;
    g.lineWidth = 2;
    [10, 16, 22].forEach(function (x) {
      g.beginPath();
      if (snow) {
        g.arc(x, 28, 1.8, 0, Math.PI * 2);
        g.fill();
      } else {
        g.moveTo(x, 26);
        g.lineTo(x - 2, 31);
        g.stroke();
      }
    });
  }

  function buildIcons() {
    icons.clear = makeIcon(function (g) { sunShape(g, 16, 16, 6); });
    icons.clearNight = makeIcon(function (g) { moonShape(g, 16, 16, 9); });
    icons.partly = makeIcon(function (g) { sunShape(g, 12, 11, 4.5); cloudShape(g, '#dfe7f2'); });
    icons.partlyNight = makeIcon(function (g) { moonShape(g, 12, 11, 6); cloudShape(g, '#c9d3e0'); });
    icons.cloudy = makeIcon(function (g) { cloudShape(g, '#b8c4d4'); });
    icons.fog = makeIcon(function (g) {
      g.strokeStyle = '#b8c4d4';
      g.lineWidth = 2.5;
      [11, 17, 23].forEach(function (y) {
        g.beginPath(); g.moveTo(6, y); g.lineTo(26, y); g.stroke();
      });
    });
    icons.rain = makeIcon(function (g) { g.translate(0, -3); cloudShape(g, '#9fb0c6'); drops(g, '#5fb4ff'); });
    icons.snow = makeIcon(function (g) { g.translate(0, -3); cloudShape(g, '#c9d3e0'); drops(g, '#ffffff', true); });
    icons.thunder = makeIcon(function (g) {
      g.translate(0, -3);
      cloudShape(g, '#8090a6');
      g.fillStyle = '#ffd22e';
      g.beginPath();
      g.moveTo(17, 22); g.lineTo(12, 30); g.lineTo(16, 30); g.lineTo(14, 35); g.lineTo(21, 27); g.lineTo(17, 27); g.lineTo(19, 22);
      g.fill();
    });
  }

  // WMO 天気コード → アイコン
  function iconFor(code, night) {
    if (code == null) return null;
    if (code === 0) return night ? icons.clearNight : icons.clear;
    if (code <= 2) return night ? icons.partlyNight : icons.partly;
    if (code === 3) return icons.cloudy;
    if (code === 45 || code === 48) return icons.fog;
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return icons.snow;
    if (code >= 95) return icons.thunder;
    return icons.rain;
  }

  // ---- データ ----
  var planes = [];
  var planeDataTime = 0;
  var cities = [];
  var weatherTime = 0;
  var newsTime = 0;

  function getJSON(url, cb) {
    fetch(url).then(function (r) { return r.json(); }).then(cb).catch(function (err) {
      console.warn(url, err);
    });
  }

  function loadPlanes() {
    getJSON('api/planes', function (data) {
      if (!data.time || data.time === planeDataTime) return;
      planeDataTime = data.time;
      var all = data.states;
      // 上限を超える分は均等に間引く
      var step = Math.max(1, all.length / MAX_PLANES);
      var list = [];
      for (var i = 0; i < all.length; i += step) {
        var s = all[Math.floor(i)];
        list.push({
          lon: s[0], lat: s[1],
          dLat: Math.cos(s[2] * RAD) * s[3] / 111320,                              // 度/秒
          dLon: Math.sin(s[2] * RAD) * s[3] / (111320 * Math.max(0.05, Math.cos(s[1] * RAD))),
          t: s[4],
        });
      }
      planes = list;
      document.getElementById('planeCount').textContent = all.length.toLocaleString();
      document.getElementById('planeTime').textContent =
        hhmm(new Date(data.time)) + ' 時点（表示 ' + list.length.toLocaleString() + ' 機・現在位置は推定）';
    });
  }

  var PANEL_CITIES = ['東京', '大阪', '札幌', '那覇', 'ソウル', 'ニューヨーク', 'ロンドン', 'パリ'];

  function loadWeather() {
    getJSON('api/weather', function (data) {
      if (!data.time || data.time === weatherTime) return;
      weatherTime = data.time;
      cities = data.cities;
      renderWeatherList();
    });
  }

  function renderWeatherList() {
    var ul = document.getElementById('weatherList');
    ul.innerHTML = '';
    PANEL_CITIES.forEach(function (name) {
      var c = cities.filter(function (x) { return x.name === name; })[0];
      if (!c) return;
      var li = document.createElement('li');
      var icon = iconFor(c.code, isNight(c.lon, c.lat));
      if (icon) {
        var img = document.createElement('img');
        img.src = icon.toDataURL();
        li.appendChild(img);
      }
      var n = document.createElement('span');
      n.className = 'name';
      n.textContent = c.name;
      var t = document.createElement('span');
      t.className = 'temp';
      t.textContent = c.temp == null ? '--' : c.temp + '°';
      li.appendChild(n);
      li.appendChild(t);
      ul.appendChild(li);
    });
  }

  // ---- ニュースティッカー ----
  var tickerText = document.getElementById('tickerText');
  var tickerTrack = document.getElementById('tickerTrack');
  var pendingNews = null;
  // 1 フレーム（60Hz）にちょうど 1px 進む速さ。半端な速さだと 1px と 2px の移動が交互に起きてカクついて見える
  var TICKER_SPEED = 60; // px/秒

  function loadNews() {
    getJSON('api/news', function (data) {
      if (!data.time || data.time === newsTime || !data.items.length) return;
      newsTime = data.time;
      var text = data.items.join('　　◆　　');
      // 初回はすぐ表示、2回目以降は今流れている分が流れ切ってから差し替える
      if (tickerText.getAttribute('data-loaded')) {
        pendingNews = text;
      } else {
        tickerText.setAttribute('data-loaded', '1');
        tickerText.textContent = text;
        tickerRestart();
      }
    });
  }

  function tickerRestart() {
    tickerText.style.animation = 'none';
    tickerText.style.paddingLeft = tickerTrack.clientWidth + 'px';
    void tickerText.offsetWidth; // アニメーションをリセットさせる
    var px = tickerText.offsetWidth;
    var secs = px / TICKER_SPEED;
    tickerText.style.animation = 'ticker ' + secs.toFixed(1) + 's linear infinite';
  }

  tickerText.addEventListener('animationiteration', function () {
    if (pendingNews) {
      tickerText.textContent = pendingNews;
      pendingNews = null;
      tickerRestart();
    }
  });

  // ---- 時計 ----
  var WEEK = ['日', '月', '火', '水', '木', '金', '土'];
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function hhmm(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }

  function updateClock() {
    var d = new Date();
    document.getElementById('clock').textContent = hhmm(d);
    document.getElementById('date').textContent =
      d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日（' + WEEK[d.getDay()] + '）';
    document.getElementById('utc').textContent = 'UTC ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
  }

  // ---- 描画 ----
  function draw() {
    var t0 = performance.now();
    centerLon = startLon + (Date.now() - startTime) / 1000 * SPEED;
    centerLon = ((centerLon + 180) % 360 + 360) % 360 - 180;
    setView(centerLon, TILT);

    ctx.clearRect(0, 0, W, H);

    if (earth3d && earth3d.ready) {
      earth3d.draw(centerLon, TILT, sun.lon, sun.lat);
    } else {
      ctx.beginPath();
      addLines(graticule);
      ctx.strokeStyle = 'rgba(140,180,230,0.12)';
      ctx.lineWidth = 1;
      ctx.stroke();

      if (land) {
        ctx.beginPath();
        addPolygons(land);
        ctx.fillStyle = '#3d6b4a';
        ctx.fill();
      }

      ctx.fillStyle = 'rgba(0,4,20,0.28)';
      for (var i = 0; i < nightCircles.length; i++) {
        ctx.beginPath();
        addPolygons(nightCircles[i]);
        ctx.fill();
      }
    }

    // 航空機・都市は点が多いので経緯度から直接計算する
    var lam0 = centerLon * RAD, sp0 = vSp, cp0 = vCp;

    var now = Date.now() / 1000;
    var size = Math.max(1.5, R / 280);
    var half = size / 2;
    ctx.fillStyle = '#f5cf5a';
    ctx.beginPath();
    for (var j = 0; j < planes.length; j++) {
      var p = planes[j];
      var dt = Math.min(now - p.t, 1800); // 前回取得からの経過分だけ進めて現在位置を推定
      var lat = p.lat + p.dLat * dt;
      if (lat > 89 || lat < -89) continue;
      var phi = lat * RAD, dl = (p.lon + p.dLon * dt) * RAD - lam0;
      var cphi = Math.cos(phi), sphi = Math.sin(phi), cdl = Math.cos(dl);
      if (sp0 * sphi + cp0 * cphi * cdl < 0.03) continue;
      ctx.rect(cx + R * cphi * Math.sin(dl) - half, cy - R * (cp0 * sphi - sp0 * cphi * cdl) - half, size, size);
    }
    ctx.fill(); // 1機ずつ fillRect するより、まとめて1回で塗る方が速い

    // 都市の天気
    var iconSize = Math.max(18, R / 14);
    var fontPx = Math.max(10, Math.round(R / 30));
    ctx.font = fontPx + 'px sans-serif';
    ctx.textBaseline = 'middle';
    for (var k = 0; k < cities.length; k++) {
      var c = cities[k];
      var cphi2 = Math.cos(c.lat * RAD), sphi2 = Math.sin(c.lat * RAD), dl2 = c.lon * RAD - lam0;
      var cdl2 = Math.cos(dl2);
      var vis = sp0 * sphi2 + cp0 * cphi2 * cdl2;
      if (vis < 0.25) continue;
      var x = cx + R * cphi2 * Math.sin(dl2), y = cy - R * (cp0 * sphi2 - sp0 * cphi2 * cdl2);
      ctx.globalAlpha = Math.min(1, (vis - 0.25) * 4);
      var icon = iconFor(c.code, isNight(c.lon, c.lat));
      if (icon) ctx.drawImage(icon, x - iconSize / 2, y - iconSize / 2, iconSize, iconSize);
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      var label = c.name + (c.temp == null ? '' : ' ' + c.temp + '°');
      ctx.fillText(label, x + iconSize / 2 + 3, y + 1);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(label, x + iconSize / 2 + 2, y);
    }
    ctx.globalAlpha = 1;

    if (DEBUG) {
      document.getElementById('debug').textContent =
        'draw ' + (performance.now() - t0).toFixed(1) + 'ms  ' + actualFps.toFixed(1) + 'fps  ' +
        W + 'x' + H + '  planes ' + planes.length + (earth3d ? '  gpu: ' + earth3d.renderer : '');
    }
  }

  var lastFrame = 0;
  var frameInterval = 1000 / FPS;
  var actualFps = 0; // 実際に出ているフレームレート（デバッグ表示用、なめらかに平均）
  function loop(t) {
    requestAnimationFrame(loop);
    if (t - lastFrame < frameInterval - 2) return;
    if (lastFrame) {
      var fps = 1000 / (t - lastFrame);
      actualFps = actualFps ? actualFps * 0.9 + fps * 0.1 : fps;
    }
    lastFrame = t;
    draw();
  }

  // ---- 起動 ----
  buildIcons();
  graticule = buildGraticule();
  updateSun();
  updateClock();
  window.addEventListener('resize', resize);
  resize();

  getJSON('https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/land-110m.json', function (topo) {
    land = toPolygons(topojson.feature(topo, topo.objects.land));
  });

  loadPlanes();
  loadWeather();
  if (NEWS) {
    loadNews();
    setInterval(loadNews, 2 * 60 * 1000);
  } else {
    document.getElementById('ticker').style.display = 'none';
  }
  setInterval(loadPlanes, 60 * 1000);
  setInterval(loadWeather, 5 * 60 * 1000);
  setInterval(updateClock, 1000);
  setInterval(function () { updateSun(); renderWeatherList(); }, 60 * 1000);

  requestAnimationFrame(loop);
})();
