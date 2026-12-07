window.EmployeeProgress = (() => {
  const labels = { accepted: 'Accepted', challan: 'Challans', packing: 'Sent for packing', invoice: 'Final invoices', packed: 'Packed' };
  let sequence = 0;
  const esc = (s) =>
    String(s ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  const fmt = (n) => Number(n).toLocaleString('en-IN');
  const sum = (c, keys) => keys.reduce((n, k) => n + (Number(c[k]) || 0), 0);
  function dates(from, to) {
    const list = [];
    const d = new Date(from + 'T00:00:00Z');
    while (d.toISOString().slice(0, 10) <= to) {
      list.push(d.toISOString().slice(0, 10));
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return list;
  }
  function shortDate(date) {
    return new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    }).format(new Date(date + 'T00:00:00Z'));
  }
  function legend(keys) {
    return (
      '<div class="progress-legend">' +
      keys.map((k) => '<span><i class="progress-' + k + '"></i>' + labels[k] + '</span>').join('') +
      '</div>'
    );
  }
  function barRows(rows, keys) {
    if (!rows.length)
      return '<div class="progress-empty">No activity recorded for this period.</div>';
    const max = rows.reduce((highest, row) => Math.max(highest, sum(row.counts, keys)), 1);
    return (
      '<div class="progress-rows">' +
      rows
        .map((r) => {
          const total = sum(r.counts, keys);
          const description = keys.map((k) => labels[k] + ': ' + fmt(r.counts[k] || 0)).join(', ');
          return (
            '<div class="progress-row"><span class="progress-row-label" title="' +
            esc(r.label) +
            '">' +
            esc(r.label) +
            '</span><span class="progress-track" role="img" title="' +
            esc(r.hasReport ? description : 'No report submitted') +
            '" aria-label="' +
            esc(r.label + ': ' + (r.hasReport ? description : 'No report submitted')) +
            '">' +
            keys
              .map(
                (k) =>
                  '<i class="progress-' +
                  k +
                  '" style="width:' +
                  (((Number(r.counts[k]) || 0) / max) * 100).toFixed(3) +
                  '%"></i>'
              )
              .join('') +
            '</span><strong>' +
            (r.hasReport ? fmt(total) : '—') +
            '</strong></div>'
          );
        })
        .join('') +
      '</div>'
    );
  }
  function card(title, period, body) {
    return (
      '<section class="progress-card"><div class="progress-card-head"><div><h3>' +
      esc(title) +
      '</h3><p>' +
      esc(period) +
      '</p></div></div>' +
      body +
      '</section>'
    );
  }
  function periodRows(reports, periods, keyForDate, labelForPeriod, keys) {
    const byPeriod = new Map(periods.map(period => [period, {
      label: labelForPeriod(period), counts: {}, hasReport: false,
    }]));
    for (const report of reports) {
      const row = byPeriod.get(keyForDate(report.date));
      if (!row) continue;
      row.hasReport = true;
      for (const key of keys) row.counts[key] = (row.counts[key] || 0) + (Number(report.counts?.[key]) || 0);
    }
    return [...byPeriod.values()];
  }
  function render(data, period = 'overview') {
    const finalStage = data.source === 'orders' ? 'packed' : 'invoice';
    const keys = data.source === 'orders' ? ['accepted', 'challan', 'packing', 'packed'] : ['challan', 'packing', 'invoice'];
    const reports = Array.isArray(data.reports) ? data.reports : [],
      selected = data.date;
    const periodChart = (title, description, rows) => card(title, description, legend(keys) + barRows(rows, keys));
    const datedChart = (title, start, description) => periodChart(
      title, shortDate(start) + ' – ' + shortDate(selected) + ' · ' + description,
      periodRows(reports, dates(start, selected), date => date, shortDate, keys)
    );
    const weekly = () => datedChart('Weekly progress', data.weekStart, 'Monday to selected date');
    const monthly = () => datedChart('Monthly progress', data.monthStart, 'month to date');
    const wrap = cards => '<div class="progress-grid">' + cards + '</div><p class="progress-footnote">A dash means no activity was recorded for that period.</p>';
    if (period === 'weekly') return wrap(weekly());
    if (period === 'monthly') return wrap(monthly());
    if (period === 'yearly') {
      const year = selected.slice(0, 4);
      const months = Array.from({ length: Number(selected.slice(5, 7)) }, (_, index) =>
        year + '-' + String(index + 1).padStart(2, '0')
      );
      const monthFormat = new Intl.DateTimeFormat('en-GB', { month: 'short', timeZone: 'UTC' });
      const rows = periodRows(reports, months, date => date.slice(0, 7), month =>
        monthFormat.format(new Date(month + '-01T00:00:00Z')), keys);
      return wrap(periodChart('Yearly progress', '1 Jan – ' + shortDate(selected) + ' ' + year + ' · by month', rows));
    }
    const daily = reports
      .filter((r) => r.date === selected)
      .map((r) => ({
        label: r.username ? r.name + ' (@' + r.username + ')' : r.name,
        counts: r.counts || {},
        hasReport: true,
      }));
    const totals = { accepted: 0, challan: 0, packing: 0, [finalStage]: 0 };
    for (const item of daily) for (const key of keys) totals[key] += Number(item.counts[key]) || 0;
    const total = sum(totals, keys);
    const colors = { accepted: '#7854ad', challan: '#315fd3', packing: '#e1a43b', packed: '#31a27b', invoice: '#31a27b' };
    let progress = 0;
    const segments = total ? keys.map(key => {
      const start = progress;
      progress += (totals[key] / total) * 100;
      return `${colors[key]} ${start.toFixed(3)}% ${progress.toFixed(3)}%`;
    }).join(',') : '';
    const pie = total
      ? '<div class="progress-pie-layout"><div class="progress-pie" role="img" aria-label="' +
        esc('Selected date: ' + keys.map((k) => labels[k] + ' ' + fmt(totals[k])).join(', ')) +
        '" style="background:conic-gradient(' + segments + ')"><span>' +
        fmt(total) +
        '<small>activities</small></span></div><div class="progress-pie-legend">' +
        keys
          .map(
            (k) =>
              '<div><span><i class="progress-' +
              k +
              '"></i>' +
              labels[k] +
              '</span><strong>' +
              fmt(totals[k]) +
              '</strong></div>'
          )
          .join('') +
        '</div></div>'
      : '<div class="progress-empty">No reported activity on this date.</div>';
    return wrap(
      card('Daily progress', shortDate(selected) + ' · by employee', legend(keys) + barRows(daily, keys)) +
      card('Work breakdown', shortDate(selected) + ' · share of recorded activities', pie) +
      weekly() + monthly()
    );
  }
  return {
    render,
    clear() {
      sequence++;
      document.getElementById('employee-progress').replaceChildren();
    },
    async load(request, date, period = 'overview') {
      const seq = ++sequence,
        box = document.getElementById('employee-progress');
      box.textContent = 'Loading progress…';
      try {
        const query = new URLSearchParams({ date, period, source: 'orders' });
        const d = await request('/api/admin/employee-progress?' + query);
        if (seq !== sequence) return;
        box.innerHTML = render(d, period);
      } catch (e) {
        if (seq === sequence) box.textContent = e.message || 'Progress could not be loaded.';
      }
    },
  };
})();
