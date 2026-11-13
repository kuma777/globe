// 生成アンビエント BGM（Web Audio API、音声ファイルなし）
// - ゆっくり移り変わるパッド和音 + ときどき鳴るベルの音
// - 残響は畳み込み（ConvolverNode）ではなく軽いフィードバックディレイで作り、古い端末でも負荷を抑える
//
// URL パラメータ:
//   ?bgm=0       BGM を鳴らさない
//   ?volume=0.3  音量（0〜1）
(function () {
  'use strict';

  var params = new URLSearchParams(location.search);
  if (params.get('bgm') === '0') return;
  var AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;

  var volume = parseFloat(params.get('volume'));
  if (isNaN(volume)) volume = 0.3;

  var ctx = new AC();
  var master = ctx.createGain();
  master.gain.value = 0;
  master.connect(ctx.destination);

  // ---- 残響（2本のフィードバックディレイ） ----
  var reverb = ctx.createGain();
  reverb.gain.value = 1;
  var wet = ctx.createGain();
  wet.gain.value = 0.6;
  wet.connect(master);
  [0.43, 0.61].forEach(function (time) {
    var delay = ctx.createDelay(1);
    delay.delayTime.value = time;
    var feedback = ctx.createGain();
    feedback.gain.value = 0.55;
    var damp = ctx.createBiquadFilter();
    damp.type = 'lowpass';
    damp.frequency.value = 1800;
    reverb.connect(delay);
    delay.connect(damp);
    damp.connect(feedback);
    feedback.connect(delay);
    damp.connect(wet);
  });

  // ---- パッド ----
  var padFilter = ctx.createBiquadFilter();
  padFilter.type = 'lowpass';
  padFilter.frequency.value = 900;
  padFilter.Q.value = 0.7;
  padFilter.connect(master);
  padFilter.connect(reverb);

  // フィルターをゆっくり開閉して、音色に揺らぎを付ける
  var lfo = ctx.createOscillator();
  lfo.frequency.value = 0.03;
  var lfoDepth = ctx.createGain();
  lfoDepth.gain.value = 450;
  lfo.connect(lfoDepth);
  lfoDepth.connect(padFilter.frequency);
  lfo.start();

  function hz(midi) { return 440 * Math.pow(2, (midi - 69) / 12); }

  // D メジャー系の、解決感の薄い和音を巡回する（MIDI ノート番号）
  var CHORDS = [
    [50, 57, 62, 64, 69],   // Dadd9
    [47, 54, 59, 62, 66],   // Bm7
    [43, 50, 54, 57, 64],   // Gmaj9
    [45, 52, 57, 59, 64],   // Asus2
    [42, 49, 54, 57, 61],   // F#m7
    [43, 50, 55, 59, 66],   // Gmaj7
  ];
  var CHORD_SECONDS = 14;
  var FADE = 6;

  function playChord(notes, start) {
    var end = start + CHORD_SECONDS + FADE;
    var env = ctx.createGain();
    env.gain.setValueAtTime(0, start);
    env.gain.linearRampToValueAtTime(0.09, start + FADE);
    env.gain.setValueAtTime(0.09, start + CHORD_SECONDS);
    env.gain.linearRampToValueAtTime(0, end);
    env.connect(padFilter);
    notes.forEach(function (n, i) {
      // 少しだけずらした2つの発振器で、うなりのある柔らかい音にする
      [-4, 4].forEach(function (cents) {
        var osc = ctx.createOscillator();
        osc.type = i === 0 ? 'sine' : 'triangle';
        osc.frequency.value = hz(n);
        osc.detune.value = cents;
        osc.connect(env);
        osc.start(start);
        osc.stop(end + 0.1);
      });
    });
    setTimeout(function () { env.disconnect(); }, (end - ctx.currentTime + 1) * 1000);
  }

  // ---- ベル（ペンタトニックの高音をときどき） ----
  var BELL_NOTES = [74, 76, 78, 81, 83, 86, 88, 90];

  function playBell(time) {
    var f = hz(BELL_NOTES[Math.floor(Math.random() * BELL_NOTES.length)]);
    var env = ctx.createGain();
    env.gain.setValueAtTime(0, time);
    env.gain.linearRampToValueAtTime(0.035, time + 0.02);
    env.gain.exponentialRampToValueAtTime(0.0001, time + 4);
    env.connect(master);
    env.connect(reverb);
    [1, 2.76].forEach(function (ratio, i) {
      var osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f * ratio;
      var g = ctx.createGain();
      g.gain.value = i === 0 ? 1 : 0.25;
      osc.connect(g);
      g.connect(env);
      osc.start(time);
      osc.stop(time + 4.1);
    });
    setTimeout(function () { env.disconnect(); }, (time + 5 - ctx.currentTime) * 1000);
  }

  // ---- スケジューラ ----
  var chordIndex = 0;
  var nextChordAt = 0;
  var nextBellAt = 0;
  var running = false;

  function tick() {
    var now = ctx.currentTime;
    // 少し先まで予約しておく（タブの処理が遅れても音が途切れないように）
    while (nextChordAt < now + 2) {
      playChord(CHORDS[chordIndex], nextChordAt);
      chordIndex = (chordIndex + 1) % CHORDS.length;
      nextChordAt += CHORD_SECONDS;
    }
    while (nextBellAt < now + 2) {
      playBell(nextBellAt);
      nextBellAt += 2.5 + Math.random() * 7;
    }
  }

  function start() {
    if (running) return;
    running = true;
    nextChordAt = ctx.currentTime + 0.1;
    nextBellAt = ctx.currentTime + 4;
    master.gain.setValueAtTime(0, ctx.currentTime);
    master.gain.linearRampToValueAtTime(volume, ctx.currentTime + 8);
    tick();
    setInterval(tick, 1000);
  }

  // ---- 自動再生の制限への対応 ----
  // Chromecast では基本そのまま鳴るが、PC のブラウザはクリック等の操作があるまで音を出せない
  var hint = document.getElementById('bgmHint');

  function onRunning() {
    if (hint) hint.style.display = 'none';
    start();
  }

  function unlock() {
    ctx.resume().then(function () {
      if (ctx.state === 'running') {
        ['click', 'keydown', 'touchstart'].forEach(function (ev) {
          document.removeEventListener(ev, unlock);
        });
        onRunning();
      }
    });
  }

  if (ctx.state === 'running') {
    onRunning();
  } else {
    if (hint) hint.style.display = 'block';
    ['click', 'keydown', 'touchstart'].forEach(function (ev) {
      document.addEventListener(ev, unlock);
    });
    unlock();
  }
})();
