// 3D 表示（?mode=3d）用の地球。WebGL2 で衛星写真を球に貼り、夜側には都市の灯りを重ねる。
// 球 1 つなので Three.js などは使わず、シェーダー 1 本で描く。
// 投影は 2D 版と同じ正射図法なので、航空機や都市のラベルは上の 2D キャンバスにそのまま描ける。
// 画像は NASA の Blue Marble / Black Marble（パブリックドメイン）。three-globe パッケージ同梱のものを CDN から読む。
(function () {
  'use strict';

  var IMG_BASE = 'https://cdn.jsdelivr.net/npm/three-globe@2.31.0/example/img/';
  var DAY_URL = IMG_BASE + 'earth-blue-marble.jpg';
  var NIGHT_URL = IMG_BASE + 'earth-night.jpg';
  // 描画負荷とメモリを抑えるため、読み込んだ画像はこの大きさに縮めて使う
  var TEX_W = 2048, TEX_H = 1024;

  var VS = [
    '#version 300 es',
    'in vec2 pos;',
    'void main() { gl_Position = vec4(pos, 0.0, 1.0); }',
  ].join('\n');

  // 画面上の各点について、球のどこが見えているか（経緯度）を逆算して色を決める
  var FS = [
    '#version 300 es',
    'precision highp float;',
    'uniform sampler2D dayTex;',
    'uniform sampler2D nightTex;',
    'uniform vec2 center;',   // 球の中心（画面座標、上が 0）
    'uniform float radius;',
    'uniform float height;',
    'uniform vec4 view;',     // 視点の cos/sin（経度 cl, sl / 緯度 cp, sp）
    'uniform vec3 sunDir;',   // 太陽方向（地球固定の座標系）
    'out vec4 color;',
    'const float PI = 3.14159265;',
    'void main() {',
    '  vec2 p = vec2(gl_FragCoord.x - center.x, center.y - (height - gl_FragCoord.y)) / radius;',
    '  float r2 = dot(p, p);',
    '  float z = sqrt(1.0 - min(r2, 1.0));',
    // 視点座標 → 地球固定の座標（app.js の transform の逆変換）
    '  float c = view.z * p.y + view.w * z;',
    '  float u = -view.w * p.y + view.z * z;',
    '  vec3 w = vec3(u * view.x - p.x * view.y, u * view.y + p.x * view.x, c);',
    '  float lon = atan(w.y, w.x);',
    '  float lat = asin(clamp(w.z, -1.0, 1.0));',
    // 経度 ±180° の継ぎ目で線が出ないよう、継ぎ目の位置が異なる 2 通りの座標から滑らかな方を選ぶ
    '  float x = lon / (2.0 * PI) + 0.5;',
    '  float u1 = fract(x);',
    '  float u2 = fract(x + 0.5) - 0.5;',
    '  vec2 uv = vec2(fwidth(u1) <= fwidth(u2) ? u1 : u2, 0.5 - lat / PI);',
    '  vec3 day = texture(dayTex, uv).rgb;',
    '  vec3 night = texture(nightTex, uv).rgb;',
    '  float s = dot(w, sunDir);',
    '  float dayAmt = smoothstep(-0.12, 0.08, s);',
    '  vec3 lit = day * (0.12 + 1.05 * clamp(s * 1.6 + 0.15, 0.0, 1.0));',
    '  vec3 col = mix(night * 1.4 + day * 0.04, lit, dayAmt);',
    '  col *= 0.7 + 0.3 * z;',                                        // 縁ほど少し暗く
    '  col = mix(col, vec3(0.38, 0.62, 1.0), pow(1.0 - z, 3.0) * (0.25 + 0.5 * dayAmt));', // 大気
    '  float alpha = r2 > 1.0 ? 0.0 : clamp((1.0 - sqrt(r2)) * radius / 1.5, 0.0, 1.0);', // 縁のギザギザを抑える
    '  color = vec4(col * alpha, alpha);',
    '}',
  ].join('\n');

  function compile(gl, type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    return sh;
  }

  // canvas に WebGL2 の地球を描く。使えない環境では null を返す（呼び出し側は 2D 表示のままにする）
  function create(canvas, onReady) {
    var gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false });
    if (!gl) return null;

    var prog;
    try {
      prog = gl.createProgram();
      gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
      gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    } catch (err) {
      console.warn('globe3d:', err);
      return null;
    }
    gl.useProgram(prog);

    var loc = {};
    ['dayTex', 'nightTex', 'center', 'radius', 'height', 'view', 'sunDir'].forEach(function (name) {
      loc[name] = gl.getUniformLocation(prog, name);
    });
    gl.uniform1i(loc.dayTex, 0);
    gl.uniform1i(loc.nightTex, 1);

    // 球を囲む四角形だけを描く（画面全体を塗るより処理するピクセルが少ない）
    var buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    var posLoc = gl.getAttribLocation(prog, 'pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    var W = 1, H = 1;
    var pending = 2;
    var api = { ready: false };

    // 実際に描画している GPU の名前（Pi で GPU が使えているか、CPU による代替描画かの確認用）
    var dbg = gl.getExtension('WEBGL_debug_renderer_info');
    api.renderer = gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER);

    function loadTexture(url, unit) {
      var tex = gl.createTexture();
      var img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = function () {
        var c = document.createElement('canvas');
        c.width = TEX_W;
        c.height = TEX_H;
        c.getContext('2d').drawImage(img, 0, 0, TEX_W, TEX_H);
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        if (--pending === 0) {
          api.ready = true;
          if (onReady) onReady();
        }
      };
      img.onerror = function () { console.warn('globe3d: failed to load', url); };
      img.src = url;
    }
    loadTexture(DAY_URL, 0);
    loadTexture(NIGHT_URL, 1);

    api.resize = function (width, height, cx, cy, R) {
      W = width;
      H = height;
      gl.viewport(0, 0, W, H);
      gl.uniform2f(loc.center, cx, cy);
      gl.uniform1f(loc.radius, R);
      gl.uniform1f(loc.height, H);
      var m = 2;
      var x0 = (cx - R - m) / W * 2 - 1, x1 = (cx + R + m) / W * 2 - 1;
      var y0 = 1 - (cy + R + m) / H * 2, y1 = 1 - (cy - R - m) / H * 2;
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([x0, y0, x1, y0, x0, y1, x1, y1]), gl.STATIC_DRAW);
    };

    api.draw = function (lonDeg, latDeg, sunLon, sunLat) {
      var RAD = Math.PI / 180;
      gl.uniform4f(loc.view, Math.cos(lonDeg * RAD), Math.sin(lonDeg * RAD), Math.cos(latDeg * RAD), Math.sin(latDeg * RAD));
      var sl = sunLon * RAD, sb = sunLat * RAD;
      gl.uniform3f(loc.sunDir, Math.cos(sb) * Math.cos(sl), Math.cos(sb) * Math.sin(sl), Math.sin(sb));
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    return api;
  }

  window.Globe3D = { create: create };
})();
