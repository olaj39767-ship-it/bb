// Line charts drawn as SVG, no library. A page puts chartBox(id, spec) in its HTML; drawCharts() fills the boxes in.
// spec: { labels, titles, series: [{ name, values, color, area }], format, tick, height, marker: { value, label }, summary, spark }
const chartSpecs = new Map();
const svgEl = (name, attrs = {}, text) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text !== undefined) el.textContent = text;
  return el;
};

function chartBox(id, spec) {
  chartSpecs.set(id, spec);
  if (spec.spark) return `<div class="spark" data-chart="${id}" aria-hidden="true"></div>`;
  const legend = spec.series.length > 1
    ? `<div class="legend">${spec.series.map((s) => `<span><i style="background:${s.color}"></i>${s.name}</span>`).join('')}</div>` : '';
  return `${legend}<div class="chart" data-chart="${id}" tabindex="0" role="img" style="height:${spec.height ?? 220}px"></div>`;
}

// Round numbers for the axis, always including zero
function niceTicks(min, max, count = 4) {
  min = Math.min(0, min); max = Math.max(0, max);
  if (min === max) return [0]; // nothing recorded yet: just the baseline
  const rough = (max - min) / count;
  const base = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * base).find((s) => s >= rough);
  const ticks = [];
  for (let v = Math.floor(min / step) * step; v < max + step * 0.999; v += step) ticks.push(Math.round(v * 1000) / 1000);
  return ticks;
}

function drawChart(box, spec) {
  const width = box.clientWidth, height = box.clientHeight;
  if (!width || !height) return;
  const all = spec.series.flatMap((s) => s.values).filter((v) => v !== null);
  const ticks = niceTicks(Math.min(...all, spec.marker?.value ?? 0), Math.max(...all, spec.marker?.value ?? 0));
  const [lo, hi] = spec.spark ? [Math.min(0, ...all), Math.max(1, ...all)] : [ticks[0], ticks.at(-1) || (ticks[0] ? 0 : 1)];
  const labels = ticks.map(spec.tick ?? String);
  const pad = spec.spark ? { l: 2, r: 4, t: 4, b: 3 } : { l: Math.max(...labels.map((t) => t.length)) * 6.6 + 12, r: 12, t: 12, b: 26 };
  const n = spec.labels.length;
  const x = (i) => pad.l + (n < 2 ? 0 : (i / (n - 1)) * (width - pad.l - pad.r));
  const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (height - pad.t - pad.b);
  const svg = svgEl('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' });

  if (!spec.spark) {
    ticks.forEach((t, i) => {
      svg.append(svgEl('line', { class: t === 0 ? 'axis' : 'grid', x1: pad.l, x2: width - pad.r, y1: y(t), y2: y(t) }));
      svg.append(svgEl('text', { x: pad.l - 8, y: y(t) + 4, 'text-anchor': 'end' }, labels[i]));
    });
    const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((width - pad.l) / 72))));
    for (let i = 0; i < n; i += every) svg.append(svgEl('text', { x: x(i), y: height - 6, 'text-anchor': i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle' }, spec.labels[i]));
    if (spec.marker) {
      svg.append(svgEl('line', { class: 'marker', x1: pad.l, x2: width - pad.r, y1: y(spec.marker.value), y2: y(spec.marker.value) }));
      svg.append(svgEl('text', { class: 'marker-label', x: pad.l + 6, y: y(spec.marker.value) + 16 }, spec.marker.label));
    }
  }
  for (const s of spec.series) {
    const points = s.values.map((v, i) => (v === null ? null : [x(i), y(v)])).filter(Boolean);
    if (!points.length) continue;
    const path = points.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(1)} ${py.toFixed(1)}`).join('');
    if (s.area) svg.append(svgEl('path', { class: 'area', d: `${path}L${points.at(-1)[0]} ${y(0)}L${points[0][0]} ${y(0)}Z`, fill: s.color, 'fill-opacity': 0.14 }));
    svg.append(svgEl('path', { class: 'line', pathLength: 1, d: path, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    const [ex, ey] = points.at(-1);
    svg.append(svgEl('circle', { class: 'dot', cx: ex, cy: ey, r: spec.spark ? 2.5 : 4, fill: s.color }));
  }
  box.replaceChildren(svg);
  if (spec.spark) return;

  // Pointing at the chart (or arrow keys once it has focus) shows every value at that date
  box.setAttribute('aria-label', spec.summary ?? '');
  const hair = svgEl('line', { class: 'hair', y1: pad.t, y2: height - pad.b, visibility: 'hidden' });
  const dots = spec.series.map((s) => svgEl('circle', { class: 'dot', r: 4.5, fill: s.color, visibility: 'hidden' }));
  svg.append(hair, ...dots);
  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  tip.hidden = true;
  tip.setAttribute('role', 'status');
  box.append(tip);
  let at = n - 1;
  const show = (i) => {
    at = Math.max(0, Math.min(n - 1, i));
    hair.setAttribute('x1', x(at)); hair.setAttribute('x2', x(at)); hair.setAttribute('visibility', 'visible');
    const title = document.createElement('span');
    title.textContent = (spec.titles ?? spec.labels)[at];
    const rows = spec.series.flatMap((s, k) => {
      const v = s.values[at];
      dots[k].setAttribute('visibility', v === null ? 'hidden' : 'visible');
      if (v === null) return [];
      dots[k].setAttribute('cx', x(at)); dots[k].setAttribute('cy', y(v));
      const row = document.createElement('div'), key = document.createElement('i'), value = document.createElement('b'), name = document.createElement('small');
      key.style.background = s.color; value.textContent = spec.format(v); name.textContent = s.name;
      row.append(key, value, name);
      return [row];
    });
    tip.replaceChildren(title, ...rows);
    tip.hidden = false;
    const right = x(at) + 14 + tip.offsetWidth < width;
    tip.style.left = `${Math.max(0, right ? x(at) + 14 : x(at) - 14 - tip.offsetWidth)}px`;
  };
  const hide = () => { tip.hidden = true; [hair, ...dots].forEach((el) => el.setAttribute('visibility', 'hidden')); };
  box.onpointermove = box.onpointerdown = (e) => show(Math.round(((e.clientX - box.getBoundingClientRect().left - pad.l) / (width - pad.l - pad.r)) * (n - 1)));
  box.onpointerleave = box.onblur = hide;
  box.onkeydown = (e) => {
    const move = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (move) { e.preventDefault(); show(tip.hidden ? n - 1 : at + move); } else if (e.key === 'Escape') hide();
  };
}

function drawCharts() {
  document.querySelectorAll('[data-chart]').forEach((box) => drawChart(box, chartSpecs.get(box.dataset.chart)));
}
let chartResize;
window.addEventListener('resize', () => { clearTimeout(chartResize); chartResize = setTimeout(drawCharts, 80); });
