function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}

function statusClass(status) {
  var s = String(status || '').toLowerCase();
  if (s.indexOf('deliver') >= 0) return 'ok';
  if (s.indexOf('transit') >= 0 || s.indexOf('dispatch') >= 0 || s.indexOf('ship') >= 0)
    return 'warn';
  if (s.indexOf('cancel') >= 0 || s.indexOf('return') >= 0) return 'err';
  return '';
}

function dispatchTime(value) {
  var text = String(value || '').trim(),
    m = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    var time = Date.parse(text);
    return isNaN(time) ? -Infinity : time;
  }
  return -Infinity;
}
function courierName(name) {
  return String(name || '')
    .trim()
    .replace(/[A-Za-z]{4,}/g, function (w) {
      return w === 'DTDC' ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    });
}
function docketCard(d) {
  var dno = String(d.docketNo || '');
  var hasDocket = !!dno && dno.indexOf('MOB-') !== 0 && dno.indexOf('STORE-') !== 0;
  var number = String(d.tracking || '').trim() || (hasDocket ? dno : '');
  var courier = courierName(d.courier);
  var courierLinks = {
    XPINDIA: 'https://tracking.xpindia.in/track-order#/Homepage',
    DELHIVERY: 'https://www.delhivery.com/',
    DTDCEXPRESSLTD: 'https://www.dtdc.com/track-your-shipment/',
    BLUEDART: 'https://www.bluedart.com/',
    OLSLOGISTICS: 'https://www.olslogistics.in/tracking',
  };
  var courierKey = String(d.courier || '')
    .toUpperCase()
    .replace(/\s+/g, '');
  var link =
    d.trackUrl ||
    (Object.prototype.hasOwnProperty.call(courierLinks, courierKey) ? courierLinks[courierKey] : '');

  var details = '';
  function add(label, val, wide) {
    if (val)
      details +=
        '<div class="docket-field' +
        (wide ? ' wide' : '') +
        '"><dt>' +
        esc(label) +
        '</dt><dd>' +
        esc(val) +
        '</dd></div>';
  }
  add('Courier', courier);
  add('No. of Boxes', d.boxes);
  add('Store Code', d.organization);
  add('Store Owner', d.storeOwner);
  if (d.tracking && d.tracking !== dno) add('Tracking / AWB No.', d.tracking, true);
  add('Items', d.items, true);

  var live = '';
  if (link)
    live =
      '<div class="docket-live"><a class="docket-live-btn" href="' +
      esc(link) +
      '" target="_blank" rel="noopener noreferrer">Track live on ' +
      esc(courier || 'courier website') +
      ' <span aria-hidden="true">↗</span></a>' +
      (number
        ? '<p>Copy your number, then paste it on the courier’s website.</p>'
        : '') +
      '</div>';

  return (
    '<article class="docket-latest ' +
    statusClass(d.status) +
    '"><header><div><span class="docket-label">Docket / Invoice No.</span><strong class="docket-number">' +
    esc(hasDocket ? dno : 'Dispatch details') +
    '</strong>' +
    (number
      ? '<button type="button" class="docket-copy" data-copy="' +
        esc(number) +
        '">Copy ' +
        (hasDocket && number !== dno ? 'tracking no.' : 'number') +
        '</button>'
      : '') +
    '</div><div class="docket-date"><span class="docket-label">Dispatched</span><strong>' +
    esc(d.dispatchDate || 'Unavailable') +
    '</strong>' +
    (d.status ? '<span class="docket-status">' + esc(d.status) + '</span>' : '') +
    '</div></header>' +
    live +
    (details ? '<dl>' + details + '</dl>' : '') +
    '</article>'
  );
}
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return Promise.reject(new Error('Clipboard unavailable'));
}

document.addEventListener('DOMContentLoaded', function () {
  var form = document.getElementById('trackForm');
  if (!form) return;
  var msg = form.querySelector('.msg');
  var results = document.getElementById('results');

  results.addEventListener('click', function (e) {
    var button = e.target.closest('.docket-copy');
    if (!button) return;
    var label = button.dataset.label || button.textContent;
    button.dataset.label = label;
    copyText(button.dataset.copy)
      .then(function () {
        button.textContent = 'Copied ✓';
      })
      .catch(function () {
        button.textContent = 'Press and hold the number to copy';
      })
      .finally(function () {
        setTimeout(function () {
          button.textContent = label;
        }, 2500);
      });
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var phone = document.getElementById('phone').value.trim();
    var store = document.getElementById('store').value.trim();
    if (!phone && !store) {
      msg.className = 'msg err';
      msg.style.display = 'block';
      msg.textContent = 'Please enter a mobile number or store code.';
      return;
    }
    msg.style.display = 'none';
    results.innerHTML = '<p class="note">Looking up your dockets…</p>';
    var btn = form.querySelector('button[type=submit]');
    var label = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Tracking…';
    }

    var url = phone
      ? '/api/docket?track=1&phone=' + encodeURIComponent(phone)
      : '/api/docket?track=1&store=' + encodeURIComponent(store);

    fetch(url)
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, j: j };
        });
      })
      .then(function (res) {
        if (!res.ok || !res.j.ok) {
          msg.className = 'msg err';
          msg.style.display = 'block';
          msg.textContent = (res.j && res.j.message) || 'Lookup failed. Please try again.';
          results.innerHTML = '';
          return;
        }
        if (typeof res.j.searchesLeft === 'number') {
          msg.className = 'msg';
          msg.style.display = 'block';
          msg.textContent =
            res.j.searchesLeft === 0
              ? 'That was your last docket search for today.'
              : res.j.searchesLeft +
                (res.j.searchesLeft === 1 ? ' search' : ' searches') +
                ' left today.';
        }
        if (!res.j.found) {
          results.innerHTML =
            '<div class="msg err" style="display:block;max-width:640px;margin:0 auto">No docket found for this number yet. If your order was dispatched recently, please allow some time or contact us.</div>';
          return;
        }
        var dockets = res.j.dockets.slice().sort(function (a, b) {
          var x = dispatchTime(a.dispatchDate),
            y = dispatchTime(b.dispatchDate);
          return x === y ? 0 : x > y ? -1 : 1;
        });
        // Customers see only their latest docket. Same-day ties keep the API order,
        // which puts the most recently added docket first.
        results.innerHTML =
          '<h3 class="docket-latest-title">Your latest docket</h3>' + docketCard(dockets[0]);
      })
      .catch(function () {
        msg.className = 'msg err';
        msg.style.display = 'block';
        msg.textContent = 'Network error. Is the server running?';
        results.innerHTML = '';
      })
      .finally(function () {
        if (btn) {
          btn.disabled = false;
          btn.textContent = label;
        }
      });
  });
});

// Prefill tracking from an order card without submitting the form.
document.addEventListener('DOMContentLoaded', function () {
  var store = new URLSearchParams(location.search).get('store') || '';
  if (/^[0-9]{1,40}$/.test(store)) document.getElementById('store').value = store;
});
