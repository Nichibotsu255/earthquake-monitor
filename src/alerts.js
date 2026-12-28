const minutesOfDay = value => {
  const [h,m] = value.split(':').map(Number);
  return h * 60 + m;
};

function isQuiet(now = new Date()) {
  if (!prefs.quiet) return false;
  const t = now.getHours() * 60 + now.getMinutes();
  const start = minutesOfDay(prefs.start), end = minutesOfDay(prefs.end);
  return start < end ? t >= start && t < end : t >= start || t < end;
}

function matchesAlert(item) {
  const regions = prefs.alertPlace.split(/[,，、;；\n]+/).map(searchText).filter(Boolean);
  if (regions.length && !regions.some(q => matchesPlace(item,q) ||
      item.points?.some(p => searchText(p.pref + p.addr).includes(q)))) return false;
  const intensity = item.src === 'JMA' ? prefs.alertInt : 0;
  if (!prefs.alertMag && !intensity) return true;
  return !!((prefs.alertMag && item.mag !== null && item.mag >= prefs.alertMag) ||
    (intensity && item.intScale !== 46 && item.intScale >= intensity));
}

function shouldNotifyJP(item, fresh) {
  const levels = item.bulletins.filter(id => jpNotices.has(id)).map(id => jpNotices.get(id));
  const previous = Math.max(0, ...levels);
  const level = item.intScale ?? 0;
  // A source-only report can arrive before any stations corroborate an earlier
  // prompt. Keep its row and marker independent. Defer sound, not association.
  if (fresh && !levels.length && item.issueType === 'Destination' && !level &&
      [...events.jp.values()].some(other => other.ts === item.ts && !hasCoordinates(other) &&
        other.issueType === 'ScalePrompt' && other.bulletins.some(id => jpNotices.has(id)))) return false;
  const notify = fresh && (!levels.length || (previous > 0 && level > previous && level >= 30));
  for (const id of item.bulletins) jpNotices.set(id, Math.max(previous, level));
  return notify;
}

/* Audio feedback for incoming reports */
function getAC() {
  if (!audioCtx) audioCtx = new (window.AudioContext||window.webkitAudioContext)();
  return audioCtx;
}
function addOsc(ctx, freq, type, start, dur, vol) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.connect(g); g.connect(ctx.destination);
  vol *= prefs.volume / 100;
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(0, start);
  g.gain.linearRampToValueAtTime(vol, start + 0.015);
  g.gain.setValueAtTime(vol, start + dur - 0.03);
  g.gain.linearRampToValueAtTime(0, start + dur);
  o.start(start); o.stop(start + dur + 0.01);
}
function playEEW(intScale, mag) {
  if (!soundOn || !prefs.volume || isQuiet() || historicalPage) return;
  try {
    const ctx = getAC(), t = ctx.currentTime;
    if (intScale >= 50) {
      // 緊急地震速報 — urgent ascending triplets × 2  (large quake)
      for (let r = 0; r < 2; r++) {
        const off = r * 1.05;
        addOsc(ctx, 880,  'square', t+off+0.00, 0.14, 0.22);
        addOsc(ctx, 1100, 'square', t+off+0.18, 0.14, 0.22);
        addOsc(ctx, 1320, 'square', t+off+0.36, 0.14, 0.22);
        // sustained warning tone
        addOsc(ctx, 880,  'sine',   t+off+0.55, 0.40, 0.18);
      }
    } else if (intScale >= 30) {
      // 震度3-4 medium alert — "チャラン" two-note descend
      addOsc(ctx, 1046, 'sine', t+0.00, 0.18, 0.18);
      addOsc(ctx, 880,  'sine', t+0.22, 0.22, 0.18);
      if (intScale >= 40) {
        addOsc(ctx, 1046, 'sine', t+0.55, 0.18, 0.15);
        addOsc(ctx, 880,  'sine', t+0.77, 0.22, 0.15);
      }
    } else {
      // 震度1-2 gentle ping
      addOsc(ctx, 880, 'sine', t, 0.12, 0.10);
    }
  } catch(e) {}
}

function beepCN(mag) {
  if (!soundOn || !prefs.volume || isQuiet() || historicalPage) return;
  try {
    const ctx = getAC(), t = ctx.currentTime;
    if (mag >= 5) {
      addOsc(ctx, 660, 'sine', t,      0.18, 0.16);
      addOsc(ctx, 440, 'sine', t+0.22, 0.22, 0.16);
    } else {
      addOsc(ctx, 660, 'sine', t, 0.12, 0.10);
    }
  } catch(e){}
}

/* ══════════════════════════════════════
   ALERT BANNER
══════════════════════════════════════ */
let abTimer = null;
function showAlert(mag, intScale, loc) {
  byId('ab-mag').textContent = magnitudeText(mag);
  const im = intMeta(intScale);
  const intEl = document.getElementById('ab-int');
  if (im) {
    intEl.textContent = im.label;
    intEl.style.background = im.bg;
    intEl.style.color = im.color;
    intEl.style.border = `1px solid ${im.color}`;
  } else {
    intEl.textContent = '';
    intEl.removeAttribute('style');
  }
  document.getElementById('ab-loc').textContent = loc;
  document.getElementById('ab').classList.add('on');
  clearTimeout(abTimer);
  abTimer = setTimeout(closeAB, 15000);
}
window.closeAB = () => document.getElementById('ab').classList.remove('on');
