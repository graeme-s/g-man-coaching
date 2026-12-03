{
  const T = (id) => dash.data(id);
  const one = (id) => { const s = T(id); return s.status === 'ok' && s.data.length ? s.data[0] : null; };
  const settle = (el, id) => { if (T(id).status !== 'loading') el.classList.remove('dash-skeleton'); };
  const fmt = (v, d) => (v == null || isNaN(v) ? '—' : d3.format(`,.${d}f`)(v));
  const signed = (v, d) => (v == null || isNaN(v) ? '—' : (v > 0 ? '+' : '') + d3.format(`,.${d}f`)(v));
  const when = (iso, tz) => { if (!iso) return '—'; const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString('en-GB', {timeZone: tz || undefined, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}); };
  const day = (s) => (s ? d3.utcFormat('%a %-d %b')(new Date(s.slice(0, 10) + 'T00:00:00Z')) : '—');
  const col = (i) => dash.colors[i % dash.colors.length];

  // Simple text drawings from the one-row "today" source.
  const txt = (name, id, fn) => dash.draw(name, (el) => { settle(el, id); const r = one(id); el.textContent = r ? fn(r) : '—'; });
  txt('status-word', 'today', (r) => r.status ?? '—');
  dash.draw('status-pill', (el) => { settle(el, 'today'); const r = one('today'); el.textContent = r?.status ?? '—'; el.setAttribute('data-s', r?.status ?? ''); });
  txt('form-pct', 'today', (r) => signed(r.form_pct, 0));
  txt('form-zone', 'today', (r) => (r.form_zone ?? '—').replace('_', ' '));
  txt('f-form', 'today', (r) => signed(r.form, 1));
  // Overnight readings: a value from last night, else "not recorded" plus the last known reading and its night.
  const notRec = 'not recorded last night';
  // Values the Worker sends with the readiness answer; these stand in only when it doesn't (an older Worker).
  const TH = {th_rhr_up_bpm: 5, th_rhr_up_days: 2, th_short_sleep_hours: 6, th_form_high_risk: -30, pending_until_text: '10am', flags_total: 4};
  const thv = (r, k) => r[k] ?? TH[k];
  const missing = (st, r) => (st === 'pending' ? `pending (usually syncs by ${thv(r, 'pending_until_text')})` : notRec);
  txt('fl-rhr-bpm', 'today', (r) => fmt(thv(r, 'th_rhr_up_bpm'), 0));
  txt('fl-rhr-days', 'today', (r) => fmt(thv(r, 'th_rhr_up_days'), 0));
  txt('fl-sleep-h', 'today', (r) => fmt(thv(r, 'th_short_sleep_hours'), 0));
  txt('fl-form-th', 'today', (r) => `${fmt(thv(r, 'th_form_high_risk'), 0)}${r.form_mode === 'absolute' ? ' points' : '%'}`);
  txt('r-pending-until', 'today', (r) => thv(r, 'pending_until_text'));
  txt('r-pending-until-n', 'today', (r) => thv(r, 'pending_until_text'));
  txt('r-hrv', 'today', (r) => (r.hrv == null ? missing(r.hrv_status, r) : fmt(r.hrv, 0)));
  txt('r-hrvlast', 'today', (r) => (r.hrv == null && r.hrv_last != null ? `(last: ${fmt(r.hrv_last, 0)} ms, ${day(r.hrv_last_date)})` : ''));
  txt('r-rhrlast', 'today', (r) => (r.rhr == null && r.rhr_last != null ? `(last: ${fmt(r.rhr_last, 0)} bpm, ${day(r.rhr_last_date)})` : ''));
  txt('r-sleeplast', 'today', (r) => (r.sleep_hours == null && r.sleep_last != null ? `(last: ${fmt(r.sleep_last, 1)} h, ${day(r.sleep_last_date)})` : ''));
  txt('r-hrvlo', 'today', (r) => fmt(r.hrv_low_bound, 0));
  txt('r-hrvhi', 'today', (r) => fmt(r.hrv_high_bound, 0));
  txt('r-rhr', 'today', (r) => (r.rhr == null ? missing(r.rhr_status, r) : fmt(r.rhr, 0)));
  txt('r-rhrmean', 'today', (r) => fmt(r.rhr_mean, 0));
  txt('r-sleep', 'today', (r) => (r.sleep_hours == null ? missing(r.sleep_status, r) : fmt(r.sleep_hours, 1)));
  txt('r-pending', 'today', (r) => fmt(r.pending_flags, 0));
  // Steps line under the steps tile: yesterday's total before midday, today's count so far after.
  txt('steps-now', 'today', (r) => (r.steps_display === 'today'
    ? (r.steps_today == null ? 'So far today: —' : `So far today: ${fmt(r.steps_today, 0)}`)
    : (r.steps_yesterday == null ? 'Yesterday: —' : `Yesterday: ${fmt(r.steps_yesterday, 0)}`)));
  txt('r-unknown', 'today', (r) => fmt(r.unknown_flags, 0));
  txt('r-flags-total', 'today', (r) => fmt(thv(r, 'flags_total'), 0));
  txt('l-ctl', 'today', (r) => fmt(r.ctl, 1));
  txt('l-atl', 'today', (r) => fmt(r.atl, 1));
  txt('l-ramp', 'today', (r) => signed(r.ramp, 1));
  dash.draw('d-dups', (el) => { const r = one('dup_count'); el.textContent = r ? fmt(r.count, 0) : '—'; });
  txt('d-load', 'today', (r) => fmt(r.duplicate_load_7d, 0));
  txt('d-load-one', 'today', (r) => fmt(r.duplicate_load_7d, 0));
  txt('t-asof', 'today', (r) => when(r.as_of, r.timezone));
  txt('race-name', 'today', (r) => r.next_race_name ?? '—');
  txt('race-date', 'today', (r) => day(r.next_race_date));
  txt('race-days', 'today', (r) => fmt(r.days_to_next_race, 0));
  txt('s-ftp', 'today', (r) => fmt(r.ftp, 0));
  txt('s-iftp', 'today', (r) => fmt(r.indoor_ftp, 0));
  txt('s-lthr', 'today', (r) => fmt(r.lthr, 0));
  txt('s-upd', 'today', (r) => day(r.settings_updated));
  txt('t-act', 'today', (r) => when(r.last_activity_sync, r.timezone));
  txt('t-well', 'today', (r) => when(r.last_wellness_sync, r.timezone));

  // Show the raised flags, the unknown-flags line and the duplicate notice.
  dash.onData(() => {
    const r = one('today');
    const keys = ['hrv_low', 'rhr_up', 'short_sleep', 'form_high_risk'];
    document.querySelectorAll('#flags li[data-flag]').forEach((li) => {
      const k = li.getAttribute('data-flag');
      li.hidden = !r || (k === 'none' ? keys.some((x) => r[x] === true) : r[k] !== true);
    });
    document.querySelectorAll('[data-unknown]').forEach((p) => { p.hidden = !(r && r.unknown_flags > 0); });
    document.querySelectorAll('[data-pending]').forEach((p) => { p.hidden = !(r && (r.pending_flags === 1 ? 'one' : r.pending_flags > 1 ? 'many' : null) === p.getAttribute('data-pending')); });
    // Hide a unit when its reading wasn't recorded.
    document.querySelectorAll('[data-unit]').forEach((u) => { u.hidden = !r || r[u.getAttribute('data-unit')] == null; });
    // Next race: one of three sentences.
    const race = !r ? null : r.calendar_unavailable ? 'unknown' : r.next_race_date ? 'booked' : 'none';
    document.querySelectorAll('[data-race]').forEach((p) => { p.hidden = p.getAttribute('data-race') !== race; });
    // This week's plan: the list, nothing planned, or couldn't be read.
    const wp = T('week_plan'), w0 = wp.status === 'ok' && wp.data.length ? wp.data[0] : null;
    const plan = !w0 ? null : w0.unavailable ? 'unknown' : (w0.anchors_planned + w0.bonus_planned) > 0 ? 'some' : 'none';
    document.querySelectorAll('[data-plan]').forEach((p) => { p.hidden = p.getAttribute('data-plan') !== plan; });
    const sa = one('sync_age');
    document.querySelectorAll('[data-sync]').forEach((p) => { p.hidden = !(sa && sa[p.getAttribute('data-sync')] === true); });
    const dc = one('dup_count'); document.querySelectorAll('[data-dup]').forEach((p) => { p.hidden = !(dc && (dc.count === 1 ? 'one' : dc.count > 1 ? 'many' : null) === p.getAttribute('data-dup')); });
    document.querySelectorAll('.legend i[data-sw]').forEach((i) => { i.style.background = col(+i.getAttribute('data-sw')); });
    document.querySelectorAll('[data-formmode]').forEach((p) => { p.hidden = p.getAttribute('data-formmode') !== (r && r.form_mode === 'absolute' ? 'absolute' : 'percent'); });
  });

  // This week and streak from the weekly source.
  const thisWeek = () => { const s = T('weekly'); return s.status === 'ok' ? s.data.find((w) => w.in_progress) || null : null; };
  dash.draw('week-sessions', (el) => { settle(el, 'weekly'); const w = thisWeek(); el.textContent = w ? fmt(w.sessions, 0) : '—'; });
  dash.draw('week-target', (el) => { settle(el, 'weekly'); const w = thisWeek(); el.textContent = w ? fmt(w.target, 0) : '—'; });
  dash.draw('w-streak', (el) => { settle(el, 'weekly'); const s = T('weekly'); el.textContent = s.status === 'ok' && s.data.length ? fmt(s.data[0].current_streak, 0) : '—'; });

  // A line chart with an optional band background and a tooltip.
  const chart = (el, rows, series, o = {}) => {
    el.replaceChildren();
    const W = el.clientWidth, H = el.clientHeight;
    const data = rows.map((r) => ({...r, d: new Date(r.date + 'T00:00:00Z')}));
    const vals = data.flatMap((r) => series.map((s) => r[s.key])).filter((v) => v != null && !isNaN(v));
    if (!W || !H || !vals.length) { el.textContent = '—'; return; }
    // Room for the widest y label on the left and the last date label, which hangs past its tick, on the right.
    const axes = o.axes !== false, m = {t: 8, r: axes ? 22 : 3, b: axes ? 22 : 3, l: axes ? 46 : 3};
    const x = d3.scaleUtc().domain(d3.extent(data, (r) => r.d)).range([m.l, W - m.r]);
    let [lo, hi] = d3.extent(vals); if (o.range) { lo = Math.min(lo, o.range[0]); hi = Math.max(hi, o.range[1]); }
    const pad = (hi - lo) * 0.08 || 1; let dom = [lo - pad, hi + pad];
    // A capped scale keeps everyday values readable; anything beyond is marked at the edge below.
    if (o.clamp) dom = [Math.max(dom[0], o.clamp[0]), Math.min(dom[1], o.clamp[1])];
    const y = d3.scaleLinear().domain(dom).range([H - m.b, m.t]); if (axes && !o.clamp) y.nice();
    const svg = d3.select(el).append('svg').attr('width', W).attr('height', H).attr('role', 'img').attr('aria-label', o.label || '');
    (o.bands || []).forEach((b) => { const [d0, d1] = y.domain(), top = y(Math.min(b.hi, d1)), bot = y(Math.max(b.lo, d0));
      if (bot > top) svg.append('rect').attr('x', m.l).attr('y', top).attr('width', W - m.l - m.r).attr('height', bot - top).style('fill', b.c).style('opacity', 0.16); });
    if (axes) {
      svg.append('g').attr('class', 'gm-ax').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(W < 420 ? 3 : 6).tickFormat(d3.utcFormat('%-d %b')).tickSizeOuter(0));
      svg.append('g').attr('class', 'gm-ax').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4).tickSize(-(W - m.l - m.r)).tickFormat(d3.format('~f'))).call((g) => g.select('.domain').remove());
    }
    if (o.zero) svg.append('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', y(0)).attr('y2', y(0)).style('stroke', 'var(--cds-chart-reference)');
    const cid = 'gmclip' + Math.random().toString(36).slice(2);
    if (o.clamp) svg.append('clipPath').attr('id', cid).append('rect').attr('x', m.l).attr('y', m.t).attr('width', Math.max(0, W - m.l - m.r)).attr('height', Math.max(0, H - m.t - m.b));
    series.forEach((s) => {
      if (s.dots) svg.append('g').selectAll('circle').data(data.filter((r) => r[s.key] != null)).join('circle').attr('cx', (r) => x(r.d)).attr('cy', (r) => y(r[s.key])).attr('r', 1.6).style('fill', s.c).style('opacity', 0.35);
      else svg.append('path').datum(data).attr('d', d3.line().defined((r) => r[s.key] != null).x((r) => x(r.d)).y((r) => y(r[s.key])).curve(s.step ? d3.curveStepAfter : d3.curveLinear)).attr('clip-path', o.clamp ? `url(#${cid})` : null).style('fill', 'none').style('stroke', s.c).style('stroke-width', s.w || 2).style('stroke-linejoin', 'round');
    });
    // Off-scale spikes: one marker per run of days beyond the cap, at the run's most extreme day, labelled with its true value and date.
    if (o.clamp) series.forEach((s) => {
      const [d0, d1] = y.domain(), runs = []; let cur = null;
      data.forEach((r) => { const v = r[s.key], side = v == null ? 0 : v < d0 ? -1 : v > d1 ? 1 : 0;
        if (side && cur && cur.side === side) { if (Math.abs(v) > Math.abs(cur.r[s.key])) cur.r = r; }
        else if (side) { cur = {side, r}; runs.push(cur); }
        else if (v != null) cur = null; });
      // Every run gets a marker; labels go on the most extreme first, and one that would collide with a placed label is left off.
      const placed = [];
      runs.slice().sort((a, b) => Math.abs(b.r[s.key]) - Math.abs(a.r[s.key])).forEach(({side, r}) => {
        const px = x(r.d), edge = side < 0 ? H - m.b : m.t;
        svg.append('path').attr('d', d3.symbol(d3.symbolTriangle, 36)()).attr('transform', `translate(${px},${edge + (side < 0 ? -5 : 5)}) rotate(${side < 0 ? 180 : 0})`).style('fill', s.c);
        const t = svg.append('text').attr('x', px).attr('y', edge + (side < 0 ? -13 : 20)).attr('text-anchor', 'middle')
          .style('font-size', 'var(--cds-font-size-caption)').style('fill', 'var(--color-fg)').style('paint-order', 'stroke').style('stroke', 'var(--color-panel)').style('stroke-width', 3)
          .text(`${signed(r[s.key], s.dp ?? 1)}${s.short ?? ''} (${d3.utcFormat('%-d %b')(r.d)})`);
        const tw = t.node().getComputedTextLength();
        let left = px - tw / 2;
        if (px + tw / 2 > W - m.r) { t.attr('text-anchor', 'end').attr('x', W - m.r); left = W - m.r - tw; }
        else if (left < m.l) { t.attr('text-anchor', 'start').attr('x', m.l); left = m.l; }
        if (placed.some((p) => p.side === side && left < p.right + 6 && left + tw > p.left - 6)) t.remove();
        else placed.push({side, left, right: left + tw});
      });
    });
    const tip = document.createElement('div'); tip.className = 'gm-tip'; tip.hidden = true; tip.setAttribute('aria-live', 'polite'); el.appendChild(tip);
    const hl = svg.append('line').style('stroke', 'var(--cds-chart-axis)').style('opacity', 0);
    let idx = data.length - 1;
    const show = (i) => { idx = Math.max(0, Math.min(data.length - 1, i)); const r = data[idx];
      hl.attr('x1', x(r.d)).attr('x2', x(r.d)).attr('y1', m.t).attr('y2', H - m.b).style('opacity', 1);
      tip.replaceChildren(); const h = document.createElement('b'); h.textContent = d3.utcFormat('%a %-d %b')(r.d); tip.appendChild(h);
      series.filter((s) => s.name).forEach((s) => { const l = document.createElement('div'); l.textContent = `${s.name}: ${fmt(r[s.key], s.dp ?? 1)}${s.unit || ''}`; tip.appendChild(l); });
      tip.hidden = false; tip.style.left = Math.max(0, Math.min(x(r.d) + 10, W - tip.offsetWidth - 2)) + 'px'; tip.style.top = '2px'; };
    const hide = () => { tip.hidden = true; hl.style('opacity', 0); };
    const at = (ev) => d3.leastIndex(data, (q) => Math.abs(q.d - x.invert(d3.pointer(ev)[0])));
    // Mouse hover, tap to show or hide on touch, and the arrow keys once the chart has focus.
    svg.append('rect').attr('x', m.l).attr('y', 0).attr('width', Math.max(0, W - m.l - m.r)).attr('height', H).style('fill', 'transparent').style('touch-action', 'pan-y')
      .attr('tabindex', 0).attr('role', 'group').attr('aria-label', `${o.label || 'Chart'}. Use the left and right arrow keys to read each day.`)
      .on('pointermove', (ev) => { if (ev.pointerType !== 'touch') show(at(ev)); })
      .on('pointerdown', (ev) => { if (ev.pointerType !== 'touch') return; const i = at(ev); if (!tip.hidden && i === idx) hide(); else show(i); })
      .on('pointerleave', (ev) => { if (ev.pointerType !== 'touch') hide(); })
      .on('focus', () => show(idx)).on('blur', hide)
      .on('keydown', (ev) => { const k = {ArrowLeft: idx - 1, ArrowRight: idx + 1, Home: 0, End: data.length - 1}[ev.key];
        if (ev.key === 'Escape') { hide(); return; } if (k == null) return; ev.preventDefault(); show(k); });
  };
  const daily = () => { const s = T('daily'); return s.status === 'ok' ? s.data : null; };

  // Form bands, highest first, in the units of the form mode (percent of fitness, or points). The Worker sends them; these are the edges used when it doesn't.
  const BAND_COLOURS = {transition: () => 'var(--color-warn)', fresh: () => col(0), grey: () => 'var(--cds-chart-muted)', optimal: () => 'var(--color-ok)', high_risk: () => 'var(--color-bad)'};
  const BAND_FALLBACK = [{zone: 'transition', from: 20, to: null}, {zone: 'fresh', from: 5, to: 20}, {zone: 'grey', from: -10, to: 5}, {zone: 'optimal', from: -30, to: -10}, {zone: 'high_risk', from: null, to: -30}];
  const bandsOf = (t) => { let b = []; try { b = JSON.parse(t?.form_bands || '[]'); } catch (e) { b = []; } return b.length ? b : BAND_FALLBACK; };
  const bandText = (b, u) => { const n = (v) => fmt(v, 0).replace('-', '−');
    return b.from == null ? `<${n(b.to)}${u}` : b.to == null ? `>${n(b.from)}${u}` : b.from < 0 || b.to < 0 ? `${n(b.from)} to ${n(b.to)}${u}` : `${n(b.from)}–${n(b.to)}${u}`; };
  dash.draw('form-legend', (ul) => {
    ul.replaceChildren(); const t = one('today'); if (!t) return;
    const u = t.form_mode === 'absolute' ? ' pts' : '%';
    bandsOf(t).forEach((b) => { const li = document.createElement('li'), sw = document.createElement('i'); sw.style.background = (BAND_COLOURS[b.zone] || BAND_COLOURS.grey)();
      li.append(sw, `${String(b.zone).replace('_', ' ').replace(/^./, (c) => c.toUpperCase())} ${bandText(b, u)}`); ul.appendChild(li); });
  });
  dash.draw('form-chart', (el) => {
    const rows = daily(), t = one('today'); if (!rows) { el.replaceChildren(); el.textContent = '—'; return; }
    const pct = !t || t.form_mode !== 'absolute', key = pct ? 'form_pct' : 'form', bands = bandsOf(t);
    // The scale always takes in the band edges; an open end runs off the chart.
    const edges = bands.flatMap((b) => [b.from, b.to]).filter((v) => v != null);
    chart(el, rows, [{key, c: 'var(--color-fg)', w: 1.8, name: 'Form', unit: pct ? '% of fitness' : ' points', short: pct ? '%' : '', dp: pct ? 0 : 1}], {
      zero: true, range: [Math.min(...edges) - 5, Math.max(...edges) + 5], clamp: [-60, 60], label: `Form over the last 90 days in ${pct ? 'percent of fitness' : 'points'} with Intervals form bands; scale capped at plus or minus 60, with values beyond marked at the edge`,
      bands: bands.map((b) => ({lo: b.from ?? -1e9, hi: b.to ?? 1e9, c: (BAND_COLOURS[b.zone] || BAND_COLOURS.grey)()})),
    });
  });
  dash.draw('load-chart', (el) => {
    const rows = daily(); if (!rows) { el.replaceChildren(); el.textContent = '—'; return; }
    chart(el, rows, [{key: 'ctl', c: col(0), name: 'Fitness'}, {key: 'atl', c: col(1), w: 1.4, name: 'Fatigue'}], {label: 'Fitness and fatigue over the last 90 days'});
  });

  // Body and recovery tiles: value, 28-day change coloured by whether it's good, and a sparkline.
  const TILES = {weight: {dp: 1, good: -1, u: ' kg'}, hrv: {dp: 0, good: 1, u: ' ms'}, restingHR: {dp: 0, good: -1, u: ' bpm'}, sleepSecs: {dp: 1, good: 1, u: ' h', col: 'sleepHours'}, eftp: {dp: 0, good: 1, u: ' W', step: true}, steps: {dp: 0, good: 1, u: ''}, z2_efficiency: {dp: 2, good: 1, u: ' W/bpm', cur: true, sparse: true}};
  const sum = (k) => { const s = T('trend_summary'); return s.status === 'ok' ? s.data.find((r) => r.metric === k) || null : null; };
  Object.entries(TILES).forEach(([k, o]) => {
    dash.draw('tv-' + k, (el) => { settle(el, 'trend_summary'); const r = sum(k); el.textContent = r ? fmt(k === 'eftp' || o.cur ? r.current : r.avg7, o.dp) : '—'; });
    dash.draw('tc-' + k, (el) => {
      const r = sum(k); el.removeAttribute('data-g');
      if (!r || r.change28d == null) { el.textContent = '28 days: —'; return; }
      const arrow = r.direction === 'up' ? '▲' : r.direction === 'down' ? '▼' : '▬';
      el.textContent = k === 'sleepSecs' ? `${arrow} ${signed(r.change28d_min, 0)} min in 28 days`
        : `${arrow} ${signed(r.change28d, ['hrv', 'restingHR', 'weight'].includes(k) ? 1 : o.dp)}${o.u} in 28 days`;
      // When few readings sit behind the change, say so on the tile.
      if (r.low_data) el.textContent += ` · low data (${r.now_n ?? '?'} vs ${r.then_n ?? '?'} readings)`;
      if (r.direction === 'up' || r.direction === 'down') el.setAttribute('data-g', (r.direction === 'up') === (o.good > 0) ? 'good' : 'bad');
    });
    dash.draw('sp-' + k, (el) => {
      let rows = daily(); if (!rows) { el.replaceChildren(); el.textContent = ''; return; }
      const dk = o.col || k;
      // Sparse metrics (one value per qualifying ride) are drawn point to point between rides.
      if (o.sparse) { rows = rows.filter((r) => r[dk] != null); chart(el, rows, [{key: dk, c: col(0), name: 'Ride', unit: o.u, dp: o.dp}, {key: dk, c: col(0), dots: true}], {axes: false, label: `${k} per ride over the last 90 days`}); return; }
      const ser = o.step ? [{key: dk, c: col(0), step: true, name: 'eFTP', unit: o.u, dp: o.dp}]
        : [{key: dk, c: col(0), dots: true, name: 'Day', unit: o.u, dp: o.dp}, {key: dk + '7', c: col(0), w: 1.6, name: '7-day avg', unit: o.u, dp: o.dp}];
      chart(el, rows, ser, {axes: false, label: `${k} over the last 90 days`});
    });
  });

  // Weekly sessions against the target.
  dash.draw('w-chart', (el) => {
    el.replaceChildren(); const s = T('weekly'); if (s.status !== 'ok' || !s.data.length) { el.textContent = '—'; return; }
    const d = s.data, W = el.clientWidth, H = el.clientHeight, m = {t: 18, r: 4, b: 22, l: 4}, tgt = d[d.length - 1].target;
    const x = d3.scaleBand().domain(d.map((r) => r.week_start)).range([m.l, W - m.r]).padding(0.25);
    const y = d3.scaleLinear().domain([0, Math.max(tgt ?? 0, d3.max(d, (r) => r.sessions)) + 0.5]).range([H - m.b, m.t]);
    const svg = d3.select(el).append('svg').attr('width', W).attr('height', H).attr('role', 'img').attr('aria-label', 'Sessions per week for the last 8 weeks against the target');
    const g = svg.selectAll('g.w').data(d).join('g');
    g.append('rect').attr('x', (r) => x(r.week_start)).attr('width', x.bandwidth()).attr('y', (r) => y(r.sessions)).attr('height', (r) => y(0) - y(r.sessions))
      .style('fill', (r) => (r.hit ? 'var(--color-ok)' : r.in_progress ? col(0) : 'var(--cds-chart-muted)')).style('opacity', (r) => (r.in_progress && !r.hit ? 0.6 : 1));
    g.append('text').attr('x', (r) => x(r.week_start) + x.bandwidth() / 2).attr('y', (r) => y(r.sessions) - 4).attr('text-anchor', 'middle').style('font-size', 'var(--cds-font-size-caption)').style('fill', 'var(--color-fg)').text((r) => r.sessions);
    g.append('text').attr('x', (r) => x(r.week_start) + x.bandwidth() / 2).attr('y', H - 6).attr('text-anchor', 'middle').style('font-size', 'var(--cds-font-size-caption)').style('fill', 'var(--cds-text-secondary)')
      .text((r, i) => (W < 380 && i % 2 ? '' : d3.utcFormat('%-d %b')(new Date(r.week_start + 'T00:00:00Z'))));
    if (tgt != null) svg.append('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', y(tgt)).attr('y2', y(tgt)).style('stroke', 'var(--cds-chart-reference)').style('stroke-dasharray', '4 3');
    const tip = document.createElement('div'); tip.className = 'gm-tip'; tip.hidden = true; tip.setAttribute('aria-live', 'polite'); el.appendChild(tip);
    const say = (r) => `Week of ${d3.utcFormat('%-d %b')(new Date(r.week_start + 'T00:00:00Z'))}: ${r.sessions} sessions, ${fmt(r.ride_hours, 1)} h riding${r.total_load == null ? '' : `, load ${fmt(r.total_load, 0)}`}${r.in_progress ? ' (in progress)' : ''}`;
    let open = null;
    const show = (r) => { open = r; tip.textContent = say(r); tip.hidden = false; tip.style.left = Math.max(0, Math.min(x(r.week_start), W - tip.offsetWidth - 2)) + 'px'; tip.style.top = '0px'; };
    const hide = () => { open = null; tip.hidden = true; };
    // Hover, tap to show or hide on touch, and focus (Tab or the arrow keys) for the keyboard.
    g.append('rect').attr('x', (r) => x(r.week_start)).attr('width', x.bandwidth()).attr('y', m.t).attr('height', H - m.t - m.b).style('fill', 'transparent').style('touch-action', 'pan-y')
      .attr('tabindex', 0).attr('role', 'group').attr('aria-label', (r) => say(r))
      .on('pointerenter', (ev, r) => { if (ev.pointerType !== 'touch') show(r); })
      .on('pointerdown', (ev, r) => { if (ev.pointerType !== 'touch') return; if (open === r) hide(); else show(r); })
      .on('pointerleave', (ev) => { if (ev.pointerType !== 'touch') hide(); })
      .on('focus', (ev, r) => show(r)).on('blur', hide)
      .on('keydown', (ev, r) => { const i = d.indexOf(r), n = ev.key === 'ArrowLeft' ? d[i - 1] : ev.key === 'ArrowRight' ? d[i + 1] : null;
        if (ev.key === 'Escape') hide(); else if (n) { ev.preventDefault(); svg.selectAll('g > rect[tabindex]').filter((q) => q === n).node().focus(); } });
  });

  // Aerobic efficiency: HR at 175 W headline, and one row per power bucket.
  const aer = () => { const s = T('aerobic'); return s.status === 'ok' ? s.data : null; };
  const chgBpm = (el, r) => { el.removeAttribute('data-g');
    if (!r || r.change_bpm == null) { el.textContent = r && r.bpm_now != null ? 'no earlier figure' : '—'; return; }
    el.textContent = `${r.direction === 'up' ? '▲' : r.direction === 'down' ? '▼' : '▬'} ${signed(r.change_bpm, 0)} bpm`;
    // Heart rate falling at the same power is good.
    if (r.direction === 'up' || r.direction === 'down') el.setAttribute('data-g', r.direction === 'down' ? 'good' : 'bad'); };
  dash.draw('ae-175', (el) => { settle(el, 'aerobic'); const r = (aer() || []).find((x) => x.watts === 175); el.textContent = r && r.bpm_now != null ? fmt(r.bpm_now, 0) : '—'; });
  dash.draw('ae-175c', (el) => chgBpm(el, (aer() || []).find((x) => x.watts === 175)));
  dash.draw('ae-rows', (tb) => {
    tb.replaceChildren(); const s = T('aerobic');
    if (s.status !== 'ok') { const tr = tb.insertRow(), td = tr.insertCell(); td.colSpan = 4; td.textContent = s.status === 'error' ? 'Aerobic efficiency failed to load.' : '—'; return; }
    if (!s.data.length || s.data[0].unavailable) { const tr = tb.insertRow(), td = tr.insertCell(); td.colSpan = 4; td.textContent = 'intervals.icu could not be read for this.'; return; }
    s.data.forEach((r) => {
      const tr = tb.insertRow(); tr.setAttribute('data-key', encodeURIComponent(String(r.watts)));
      tr.insertCell().textContent = `${r.watts} W`;
      const cell = (bpm, min) => { const c = tr.insertCell(); c.className = 'n'; c.textContent = bpm == null ? '—' : `${fmt(bpm, 0)} bpm`;
        const m = document.createElement('div'); m.className = 'cap'; m.textContent = min == null ? 'under 10 min' : `${fmt(min, 0)} min`; c.appendChild(m); };
      cell(r.bpm_now, r.min_now); cell(r.bpm_prev, r.min_prev);
      const c = tr.insertCell(); c.className = 'n chg'; chgBpm(c, r);
    });
  });

  // This week's plan: one line per planned session with its done state.
  dash.draw('pl-done', (el) => { const s = T('week_plan'); el.textContent = s.status === 'ok' && s.data.length ? fmt(s.data[0].anchors_done, 0) : '—'; });
  dash.draw('pl-planned', (el) => { const s = T('week_plan'); el.textContent = s.status === 'ok' && s.data.length ? fmt(s.data[0].anchors_planned, 0) : '—'; });
  dash.draw('pl-list', (ul) => {
    ul.replaceChildren(); const s = T('week_plan'); if (s.status !== 'ok' || !s.data.length) return;
    let list = []; try { list = JSON.parse(s.data[0].sessions || '[]'); } catch (e) { list = []; }
    list.forEach((x) => {
      const li = document.createElement('li'); const a = document.createElement('span');
      a.textContent = `${day(x.date)} · ${x.name ?? x.type ?? 'Session'}${x.kind === 'bonus' ? ' (bonus)' : ''}`;
      const b = document.createElement('span'); b.className = 'st';
      b.textContent = x.done === true ? 'done' : x.done === false ? 'not yet' : '—'; b.setAttribute('data-done', x.done === true ? 'yes' : x.done === false ? 'no' : '');
      li.append(a, b); ul.appendChild(li);
    });
  });

  // Power curve table.
  // Effort length as a label: seconds under a minute, minutes under an hour, else hours.
  const effort = (secs) => (secs < 60 ? `${fmt(secs, 0)} s` : secs < 3600 ? `${fmt(secs / 60, 0)} min` : `${fmt(secs / 3600, 0)} h`);
  dash.draw('p-rows', (tb) => {
    tb.replaceChildren(); const s = T('power_share');
    if (s.status !== 'ok') { const tr = tb.insertRow(), td = tr.insertCell(); td.colSpan = 4; td.textContent = s.status === 'error' ? 'Power curve failed to load.' : '—'; return; }
    s.data.forEach((r) => {
      const tr = tb.insertRow(); tr.setAttribute('data-key', encodeURIComponent(String(r.secs)));
      tr.insertCell().textContent = effort(r.secs);
      const c42 = tr.insertCell(); c42.className = 'n'; c42.textContent = r.w42 == null ? '—' : `${r.w42} W`; c42.title = r.date42 ? `Set ${day(r.date42)}` : '';
      const c90 = tr.insertCell(); c90.className = 'n'; c90.textContent = r.w90 == null ? '—' : `${r.w90} W`; c90.title = r.date90 ? `Set ${day(r.date90)}` : '';
      const cb = tr.insertCell(); const bar = document.createElement('div'); bar.className = 'zb';
      const share = r.share == null ? 0 : Math.min(1, r.share); const a = document.createElement('span'); a.style.width = `${share * 100}%`; a.style.background = col(0);
      const b = document.createElement('span'); b.style.width = `${(1 - share) * 100}%`; b.style.background = 'var(--cds-chart-muted)'; bar.append(a, b); cb.appendChild(bar);
      const pc = document.createElement('div'); pc.className = 'cap'; pc.textContent = share ? `${Math.round(share * 100)}% of 90-day best` : '—'; cb.appendChild(pc);
    });
  });

  // Recent activities table with HR-zone bars.
  dash.draw('a-rows', (tb) => {
    tb.replaceChildren(); const s = T('activities');
    if (s.status !== 'ok') { const tr = tb.insertRow(), td = tr.insertCell(); td.colSpan = 8; td.textContent = s.status === 'error' ? 'Activities failed to load.' : '—'; return; }
    if (!s.data.length) { const tr = tb.insertRow(), td = tr.insertCell(); td.colSpan = 8; td.textContent = 'No activities in the last 14 days.'; return; }
    const dur = (sec) => (sec == null ? '—' : `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`);
    s.data.forEach((r) => {
      const tr = tb.insertRow(); tr.setAttribute('data-key', encodeURIComponent(String(r.startLocal)));
      tr.insertCell().textContent = day(r.date);
      const nm = tr.insertCell(); const t = document.createElement('div');
      // Link to the activity on intervals.icu when its id is a plain id.
      if (typeof r.id === 'string' && /^[A-Za-z0-9_-]+$/.test(r.id)) { const a = document.createElement('a'); a.href = `https://intervals.icu/activities/${r.id}`; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = r.name; t.appendChild(a); }
      else t.textContent = r.name;
      nm.appendChild(t);
      if (r.is_race === true) { const b = document.createElement('span'); b.className = 'race'; b.textContent = 'race'; t.appendChild(b); }
      let z = []; try { z = JSON.parse(r.hrZoneTimes || '[]'); } catch (e) { z = []; }
      const tot = d3.sum(z); if (tot > 0) { const bar = document.createElement('div'); bar.className = 'zb'; bar.title = 'Time in heart-rate zones 1 to 7';
        z.forEach((secs, i) => { if (secs > 0) { const sp = document.createElement('span'); sp.style.width = `${(secs / tot) * 100}%`; sp.style.background = col(i); bar.appendChild(sp); } }); nm.appendChild(bar); }
      const add = (v) => { const c = tr.insertCell(); c.className = 'n'; c.textContent = v; };
      add(dur(r.movingTimeSecs)); add(r.distanceMetres == null ? '—' : fmt(r.distanceMetres / 1000, 1));
      add(r.avgPower == null ? '—' : fmt(r.avgPower, 0)); add(r.normalisedPower == null ? '—' : fmt(r.normalisedPower, 0)); add(r.avgHR == null ? '—' : fmt(r.avgHR, 0));
      const lc = tr.insertCell(); lc.className = 'n'; lc.textContent = r.trainingLoad == null ? '—' : fmt(r.trainingLoad, 0);
      if (r.hrLoad != null && r.trainingLoad != null && r.hrLoad !== r.trainingLoad) { const h = document.createElement('div'); h.className = 'cap'; h.textContent = `HR ${fmt(r.hrLoad, 0)}`; lc.appendChild(h); }
    });
  });
  // The stale-sync limits in the notes' words, from the one constant the check uses.
  dash.draw('stale-well-h', (el) => { el.textContent = String(window.GM_STALE_HOURS.wellness); });
  dash.draw('stale-act-d', (el) => { el.textContent = String(window.GM_STALE_HOURS.activity / 24); });
}
