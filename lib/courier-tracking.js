const COURIER_TRACKING = [
  { keys: ['delhivery'], url: 'https://www.delhivery.com/tracking' },
  { keys: ['blue dart', 'bluedart', 'blue-dart'], url: 'https://www.bluedart.com/tracking' },
  { keys: ['dtdc', 'desk to desk'], url: 'https://www.dtdc.com/track-your-shipment/' },
  {
    keys: ['india post', 'speed post', 'speedpost', 'postal', 'ems'],
    url: 'https://www.indiapost.gov.in/VAS/Pages/TrackConsignment.aspx',
  },
  { keys: ['ekart', 'e-kart', 'flipkart'], url: 'https://www.ekartlogistics.in/track-order' },
  { keys: ['xpressbees', 'xpress bees'], url: 'https://www.xpressbees.com/shipment/tracking' },
  { keys: ['trackon'], url: 'https://www.trackontrack.com/TrackParcel' },
  { keys: ['safexpress', 'safe express'], url: 'https://www.safexpress.com/Track-Your-Shipment' },
  { keys: ['gati'], url: 'https://www.gati.com/tracking' },
  { keys: ['shadowfax'], url: 'https://www.shadowfax.in/tracking' },
  { keys: ['ols'], url: 'https://www.olslogistics.in/tracking' },
  { keys: ['baluni'], url: 'https://trk.ecount.in/lr/baluni' },
  { keys: ['xp india', 'xpindia'], url: 'https://tracking.xpindia.in/track-order' },
];
function courierTrackUrl(courier) {
  const name = String(courier || '')
    .toLowerCase()
    .trim();
  if (!name) return '';
  for (const c of COURIER_TRACKING) {
    if (c.keys.some((k) => name.includes(k))) return c.url;
  }
  return '';
}

module.exports = { courierTrackUrl };
