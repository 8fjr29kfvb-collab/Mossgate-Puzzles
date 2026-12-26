/**
 * Cookie-free visit counter hook.
 *
 * Enabled on the play page. Mossgate Puzzles loads GoatCounter's
 * cookie-free count script and no ads or other third-party scripts.
 *
 * `enabled` is true and `src` is the site count URL
 * "https://mossgate.goatcounter.com/count".
 * GoatCounter's count script does not use cookies.
 */
export const visitCounter = {
  enabled: true,
  provider: 'goatcounter' as const,
  src: 'https://mossgate.goatcounter.com/count',
};

export function visitCounterScript(): { src: string; endpoint: string } | null {
  if (!visitCounter.enabled || !visitCounter.src) return null;
  return {
    src: 'https://gc.zgo.at/count.js',
    endpoint: visitCounter.src,
  };
}

export function installVisitCounter(doc: Document = document): void {
  const config = visitCounterScript();
  if (!config) return;
  if (doc.querySelector('script[data-mossgate-counter]')) return;
  const script = doc.createElement('script');
  script.async = true;
  script.src = config.src;
  script.dataset.goatcounter = config.endpoint;
  script.dataset.mossgateCounter = 'goatcounter';
  doc.head.appendChild(script);
}
