// api/lead.js  (função serverless; funciona na Vercel e em hosts parecidos)
// Recebe o payload do chat da Sofi AI e grava no Supabase.
// A chave service_role fica SÓ aqui (variável de ambiente), nunca na página.
import { createClient } from '@supabase/supabase-js';

// Criado só na primeira requisição: se as variáveis de ambiente faltarem, o módulo
// não quebra no carregamento (o que devolvia um 500 sem explicação) e o erro fica claro no log.
let supabase = null;
function getSupabase() {
  if (supabase) return supabase;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('SUPABASE_URL e/ou SUPABASE_SERVICE_ROLE_KEY não configuradas');
  supabase = createClient(url, key, { auth: { persistSession: false } });
  return supabase;
}

// Endereços do site que podem chamar este endpoint (separados por vírgula)
const ORIGENS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

const NIVEIS = ['quente', 'morno', 'frio'];
const INTERESSES = ['saude', 'vida', 'rc', 'patrimonial', 'unsure'];
const PRODUTOS = ['saude', 'vida', 'rc', 'patrimonial'];
const txt = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : null);

export function validar(b) {
  if (!b || typeof b !== 'object') return { erro: 'corpo inválido' };
  const lead = b.lead || {}, emp = b.empresa || {}, nec = b.necessidade || {};
  const cls = b.classificacao || {}, lgpd = b.consentimento_lgpd || {};

  if (lgpd.aceito !== true) return { erro: 'consentimento LGPD é obrigatório' };
  const nome = txt(lead.nome, 120);
  if (!nome || nome.length < 2) return { erro: 'nome inválido' };
  const whatsapp = txt(lead.whatsapp, 20);
  if (!whatsapp || !/^55\d{10,11}$/.test(whatsapp)) return { erro: 'WhatsApp inválido' };
  const email = lead.email ? txt(lead.email, 160) : null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { erro: 'e-mail inválido' };
  const cnpj = emp.cnpj ? String(emp.cnpj).replace(/\D/g, '') : null;
  if (cnpj && cnpj.length !== 14) return { erro: 'CNPJ inválido' };
  const score = Number(cls.score);
  if (!Number.isInteger(score) || score < 0 || score > 100) return { erro: 'score inválido' };
  if (!NIVEIS.includes(cls.nivel)) return { erro: 'nível inválido' };
  if (!INTERESSES.includes(nec.produto_interesse)) return { erro: 'produto de interesse inválido' };
  if (!PRODUTOS.includes(nec.produto_recomendado)) return { erro: 'produto recomendado inválido' };

  return {
    dados: {
      lead: {
        origem: txt(b.origem, 60) || 'landing-page-sofipe',
        canal: txt(b.canal, 40) || 'sofi-ai',
        nome, whatsapp, email,
        cnpj, sem_cnpj: !cnpj,
        faixa_faturamento: txt(emp.faixa_faturamento),
        produto_interesse: nec.produto_interesse,
        produto_recomendado: nec.produto_recomendado,
        faixa_vidas: txt(nec.faixa_vidas),
        prazo: txt(nec.prazo),
        score, nivel: cls.nivel,
        autocontratacao_elegivel: cls.autocontratacao_elegivel === true,
        utm: b.utm && typeof b.utm === 'object' ? b.utm : {},
        payload: b,
      },
      consentimento: {
        aceito: true,
        texto_versao: txt(lgpd.texto_versao, 20) || 'v1',
        aceito_em: lgpd.data && !isNaN(Date.parse(lgpd.data)) ? lgpd.data : new Date().toISOString(),
      },
      // opcional: [{ autor: 'sofi' | 'visitante', mensagem: '...' }]
      conversa: Array.isArray(b.conversa)
        ? b.conversa.slice(0, 80)
            .filter((m) => ['sofi', 'visitante'].includes(m?.autor) && typeof m?.mensagem === 'string')
            .map((m) => ({ autor: m.autor, mensagem: m.mensagem.slice(0, 2000) }))
        : [],
    },
  };
}

export default async function handler(req, res) {
  const origem = req.headers.origin;
  if (origem && ORIGENS.includes(origem)) {
    res.setHeader('Access-Control-Allow-Origin', origem);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ erro: 'método não permitido' });
  if (ORIGENS.length && !ORIGENS.includes(origem)) return res.status(403).json({ erro: 'origem não permitida' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ erro: 'JSON inválido' }); }
  }
  const { erro, dados } = validar(body);
  if (erro) return res.status(400).json({ erro });

  try {
    const supabase = getSupabase();
    const { data: lead, error: e1 } = await supabase.from('leads').insert(dados.lead).select('id').single();
    if (e1) throw e1;

    const { error: e2 } = await supabase.from('consentimentos').insert({ lead_id: lead.id, ...dados.consentimento });
    if (e2) throw e2;

    if (dados.conversa.length) {
      // Mensagens inseridas juntas teriam o mesmo criado_em e voltariam embaralhadas
      // no "order by criado_em". 1 ms de diferença entre elas preserva a ordem da conversa.
      const base = Date.now() - dados.conversa.length;
      const { error: e3 } = await supabase.from('conversas')
        .insert(dados.conversa.map((m, i) => ({
          lead_id: lead.id, ...m, criado_em: new Date(base + i).toISOString(),
        })));
      if (e3) throw e3;
    }

    // Fila de repasse: cada destino começa "pendente".
    // Um segundo passo (função agendada ou chamada direta) envia e marca ok/erro.
    const { error: e4 } = await supabase.from('envios_crm').insert(
      ['exact_spotter', 'rd_station', 'whatsapp'].map((destino) => ({ lead_id: lead.id, destino }))
    );
    if (e4) throw e4;

    return res.status(200).json({ ok: true, id: lead.id });
  } catch (err) {
    console.error('[api/lead]', err);
    return res.status(500).json({ erro: 'não foi possível salvar o lead' });
  }
}
