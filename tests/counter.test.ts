import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { installVisitCounter, visitCounter, visitCounterScript } from '../src/counter.ts';

type FakeScript = {
  async: boolean;
  src: string;
  dataset: Record<string, string>;
};

function fakeDocument(): { doc: Document; scripts: FakeScript[] } {
  const scripts: FakeScript[] = [];
  const doc = {
    querySelector(selector: string) {
      if (selector !== 'script[data-mossgate-counter]') return null;
      return scripts.find((script) => script.dataset.mossgateCounter) ?? null;
    },
    createElement(tag: string) {
      if (tag !== 'script') throw new Error(`unexpected tag ${tag}`);
      return { async: false, src: '', dataset: {} as Record<string, string> };
    },
    head: {
      appendChild(script: FakeScript) {
        scripts.push(script);
        return script;
      },
    },
  };
  return { doc: doc as unknown as Document, scripts };
}

describe('visit counter hook', () => {
  it('enables cookie-free GoatCounter for the Mossgate count URL', () => {
    expect(visitCounter.enabled).toBe(true);
    expect(visitCounter.provider).toBe('goatcounter');
    expect(visitCounter.src).toBe('https://mossgate.goatcounter.com/count');
    expect(visitCounterScript()).toEqual({
      src: 'https://gc.zgo.at/count.js',
      endpoint: 'https://mossgate.goatcounter.com/count',
    });
  });

  it('injects the GoatCounter script once with data-goatcounter', () => {
    const { doc, scripts } = fakeDocument();
    installVisitCounter(doc);
    installVisitCounter(doc);

    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toMatchObject({
      async: true,
      src: 'https://gc.zgo.at/count.js',
      dataset: {
        goatcounter: 'https://mossgate.goatcounter.com/count',
        mossgateCounter: 'goatcounter',
      },
    });
  });

  it('keeps the play page HTML free of hardcoded third-party scripts', () => {
    const html = readFileSync(new URL('../play/index.html', import.meta.url), 'utf8');
    const scripts = html.match(/<script/g) ?? [];
    expect(scripts).toHaveLength(1);
    expect(html).toContain('/src/main.ts');
    expect(html).not.toMatch(/gc\.zgo\.at|googletagmanager|google-analytics|fonts\.googleapis|cdn\.jsdelivr/);
    expect(html.toLowerCase()).toContain('goatcounter');
    expect(html).not.toMatch(/Cookie-free counter hook \(GoatCounter\)\. Off\./);
  });

  it('does not add the counter to the home page', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const landing = readFileSync(new URL('../landing/script.js', import.meta.url), 'utf8');
    expect(html).not.toMatch(/gc\.zgo\.at|goatcounter|data-goatcounter|installVisitCounter/i);
    expect(landing).not.toMatch(/gc\.zgo\.at|goatcounter|data-goatcounter|installVisitCounter/i);
  });
});
