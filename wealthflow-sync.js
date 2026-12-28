// WealthFlow Sync — Cloudflare Worker
// Lê suas contas na Pluggy (uso pessoal, somente leitura) e entrega ao app.
//
// Variáveis (Settings > Variables and Secrets):
//   PLUGGY_CLIENT_ID      Secret
//   PLUGGY_CLIENT_SECRET  Secret
//   APP_TOKEN             Secret  - código longo inventado por você (mínimo 20 caracteres)
//   PLUGGY_ITEMS          Texto   - Itaú=ID-1, Santander=ID-2, Banco Inter=ID-3
//   ALLOWED_ORIGIN        Texto   - https://ajsilva86-ship-it.github.io (sem barra no final)

const API = 'https://api.pluggy.ai';
const MAX_CHAMADAS = 45; // o plano grátis do Cloudflare permite 50 por execução

export default {
  async fetch(req, env) {
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || 'null',
      'Access-Control-Allow-Headers': 'Authorization',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
      'Cache-Control': 'no-store',
    };
    const json = (dados, status = 200) =>
      new Response(JSON.stringify(dados), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    if (req.method !== 'GET' || url.pathname !== '/sync') return json({ erro: 'Rota não encontrada.' }, 404);

    if (!env.APP_TOKEN || env.APP_TOKEN.length < 20) return json({ erro: 'Defina APP_TOKEN com 20 caracteres ou mais.' }, 500);
    const recebido = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
    if (!(await iguais(recebido, env.APP_TOKEN))) return json({ erro: 'Código de acesso incorreto.' }, 401);

    const from = url.searchParams.get('from') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return json({ erro: 'Data inicial inválida.' }, 400);

    const itens = lerItens(env.PLUGGY_ITEMS);
    if (!itens.length) return json({ erro: 'Preencha PLUGGY_ITEMS com Banco=ID.' }, 500);

    let chamadas = 0;
    const chama = async (caminho, opts = {}) => {
      if (++chamadas > MAX_CHAMADAS) throw new Error('limite de consultas atingido');
      const r = await fetch(API + caminho, opts);
      if (!r.ok) throw new Error('Pluggy respondeu ' + r.status);
      return r.json();
    };

    let h;
    try {
      const auth = await chama('/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: env.PLUGGY_CLIENT_ID, clientSecret: env.PLUGGY_CLIENT_SECRET }),
      });
      h = { headers: { 'X-API-KEY': auth.apiKey } };
    } catch (e) {
      return json({ erro: 'Não consegui entrar na Pluggy. Confira o Client ID e o Secret.' }, 502);
    }

    const contas = [], txns = [], avisos = [];
    for (const { banco, id } of itens) {
      let lista, lidoEm = null;
      try {
        const item = await chama('/items/' + encodeURIComponent(id), h);
        lidoEm = item.lastUpdatedAt || null;
        if (item.status === 'LOGIN_ERROR') {
          avisos.push(`${banco}: autorização vencida. Reconecte na Pluggy.`);
          continue;
        }
        if (item.status === 'OUTDATED') avisos.push(`${banco}: a última atualização do banco falhou; os dados podem estar atrasados.`);
        if (item.consentExpiresAt) {
          const dias = Math.floor((new Date(item.consentExpiresAt) - Date.now()) / 864e5);
          if (dias >= 0 && dias <= 15) avisos.push(`${banco}: autorização vence em ${dias} dia(s).`);
        }
        lista = (await chama('/accounts?itemId=' + encodeURIComponent(id), h)).results || [];
        if (!lista.length) avisos.push(`${banco}: nenhuma conta encontrada.`);
      } catch (e) {
        avisos.push(`${banco}: ${e.message}.`);
        continue;
      }
      for (const c of lista) {
        const cartao = c.type === 'CREDIT';
        let completa = true;
        const daConta = [];
        try {
          const datas = `&dateFrom=${from}`;
          let qs = `?accountId=${encodeURIComponent(c.id)}${datas}`;
          while (qs) {
            const p = await chama('/v2/transactions' + qs, h);
            for (const t of p.results || []) daConta.push(simplifica(t, banco, c.id, cartao));
            // "next" vem pronto; só completa a data se ela não estiver lá
            qs = p.next ? (p.next.includes('dateFrom=') ? p.next : p.next + datas) : null;
          }
        } catch (e) {
          completa = false;
          avisos.push(`${banco} (${cartao ? 'cartão' : 'conta'}): leitura incompleta, ${e.message}.`);
        }
        txns.push(...daConta);
        const info = { id: c.id, banco, cartao, saldo: Number(c.balance) || 0, completa, lidoEm, nome: c.marketingName || c.name || banco };
        if (cartao) {
          const cd = c.creditData || {};
          info.final = String(c.number || '').replace(/\D/g, '').slice(-4);
          info.limite = cd.creditLimit ?? null;
          info.disponivel = cd.availableCreditLimit ?? null;
          // só faturas já fechadas aparecem aqui; a última marca o início da fatura aberta
          try {
            const hoje = new Date().toISOString().slice(0, 10);
            const bills = (await chama('/bills?accountId=' + encodeURIComponent(c.id), h)).results || [];
            info.ultimoFechamento = bills.map(b => (b.billClosingDate || '').slice(0, 10)).filter(d => d && d <= hoje).sort().pop() || null;
          } catch (e) { /* sem faturas, o app só não mostra a estimativa */ }
        }
        contas.push(info);
      }
    }
    return json({ from, contas, txns, avisos });
  },
};

function lerItens(s) {
  return (s || '').split(/[,\n]/).map(p => {
    const i = p.lastIndexOf('=');
    return i < 0 ? null : { banco: p.slice(0, i).trim(), id: p.slice(i + 1).trim() };
  }).filter(x => x && x.banco && x.id);
}

// Envia só o necessário: CPF, agência, conta e dados de terceiros ficam de fora.
function simplifica(t, banco, contaId, cartao) {
  const bruto = Number(t.amountInAccountCurrency ?? t.amount) || 0;
  return {
    id: t.id, contaId, banco, cartao,
    date: diaBR(t.date),
    // No cartão a Pluggy usa compra positiva; no app, gasto é sempre negativo.
    amount: cartao ? -bruto : bruto,
    memo: t.description || t.descriptionRaw || 'Lançamento',
    catBanco: t.category || '',
  };
}

function diaBR(iso) {
  if (/^\d{4}-\d{2}-\d{2}($|T00:00:00)/.test(iso)) return iso.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

async function iguais(a, b) {
  const d = s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  const [x, y] = (await Promise.all([d(a), d(b)])).map(v => new Uint8Array(v));
  let dif = 0;
  for (let i = 0; i < x.length; i++) dif |= x[i] ^ y[i];
  return dif === 0;
}
