/**
 * Canned answers for every outside service, so the tests exercise the real
 * identification and pricing code without the network.
 */
export const CHARIZARD = {
    id: 'base1-4',
    name: 'Charizard',
    number: '4',
    rarity: 'Rare Holo',
    supertype: 'Pokémon',
    types: ['Fire'],
    set: { id: 'base1', name: 'Base', series: 'Base', printedTotal: 102, total: 102, releaseDate: '1999/01/09', ptcgoCode: 'BS' },
    images: { small: 'https://images.pokemontcg.io/base1/4.png', large: 'https://images.pokemontcg.io/base1/4_hires.png' },
    tcgplayer: {
        url: 'https://prices.pokemontcg.io/tcgplayer/base1-4',
        updatedAt: '2026/11/29',
        prices: { holofoil: { low: 300, mid: 360, high: 500, market: 350.5, directLow: null } },
    },
    cardmarket: {
        url: 'https://prices.pokemontcg.io/cardmarket/base1-4',
        updatedAt: '2026/11/29',
        prices: { averageSellPrice: 320, trendPrice: 330, avg7: 325, avg30: 328, lowPrice: 280 },
    },
};

export const PIKACHU = {
    ...CHARIZARD,
    id: 'base1-58', name: 'Pikachu', number: '58', rarity: 'Common', types: ['Lightning'],
    images: { small: 'https://images.pokemontcg.io/base1/58.png', large: 'https://images.pokemontcg.io/base1/58_hires.png' },
    tcgplayer: { url: 'https://prices.pokemontcg.io/tcgplayer/base1-58', updatedAt: '2026/11/29', prices: { normal: { low: 2, mid: 3, high: 6, market: 3.25 } } },
    cardmarket: { url: 'https://prices.pokemontcg.io/cardmarket/base1-58', updatedAt: '2026/11/29', prices: { averageSellPrice: 2.8, trendPrice: 3 } },
};

const DB = [CHARIZARD, PIKACHU];

export function geminiReply(cards) {
    return {
        candidates: [{
            content: { role: 'model', parts: [{ text: JSON.stringify({ is_pokemon_card: cards.length > 0, cards }) }] },
            finishReason: 'STOP',
        }],
    };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * @param {object} [opts]
 * @param {() => object[]} [opts.geminiCards] what Gemini "sees"
 * @param {number} [opts.delayMs] artificial latency
 * @param {{count: number}} [opts.counter]
 */
export function makeOutbound({ geminiCards = () => [], delayMs = 0, counter = { count: 0 }, pokemontcgStatus = 200 } = {}) {
    return async (req) => {
        counter.count++;
        if (delayMs) await new Promise(r => setTimeout(r, delayMs));
        const url = new URL(req.url);
        if (url.hostname === 'generativelanguage.googleapis.com') {
            if (url.pathname.includes('busy-model')) return json({ error: { code: 503, message: 'high demand' } }, 503);
            const body = await req.json().catch(() => ({}));
            const prompt = JSON.stringify(body).slice(0, 200);
            if (/ready/.test(prompt)) return json({ candidates: [{ content: { parts: [{ text: 'ready' }] } }] });
            return json(geminiReply(geminiCards(body)));
        }
        if (url.hostname === 'api.pokemontcg.io') {
            if (pokemontcgStatus !== 200) return json({ error: 'nope' }, pokemontcgStatus);
            const q = url.searchParams.get('q') || '';
            const name = /name:"([^"]+)"/.exec(q)?.[1]?.toLowerCase();
            const number = /number:"([^"]+)"/.exec(q)?.[1];
            const hits = DB.filter(c => (!name || c.name.toLowerCase() === name) && (!number || c.number === number));
            return json({ data: hits, page: 1, pageSize: 15, count: hits.length, totalCount: hits.length });
        }
        if (url.hostname === 'api.tcgdex.net') return json([]);
        if (url.hostname === 'api.frankfurter.app') return json({ amount: 1, base: 'EUR', rates: { USD: 1.08 } });
        return json({ data: [] });
    };
}
