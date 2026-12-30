// assets/admin.js — page logic for /admin/ (Super Admin panel). Requires supabase-js + auth.js loaded first.
(function () {
  var supabase = CresceForteAuth.client;
  var companiesListEl = document.getElementById('companies-list');

  // A API do CRM (apps/api) vive atrás do nginx do front dele (container
  // `web`), que roteia /api/ pro container `api` não importa qual domínio
  // bateu na borda (confirmado ao vivo pela Segurança/CRM, 2026-09-14) —
  // por isso dá pra usar o domínio público crm.cresceforte.com aqui, o
  // mesmo que app.html já usa para o card do CRM, em vez do host direto do
  // EasyPanel (que bypassa o Cloudflare).
  var PLATFORM_API_BASE = 'https://crm.cresceforte.com/api';

  // Prazo do POST que cria empresa: cortar o pedido não desfaz o que o
  // servidor já fez — por isso, sem resposta, a tela confere antes de dizer
  // qualquer coisa (ver abaixo).
  // CADASTRO QUE "EMPATAVA" (Alain, 12/11, e o mesmo em 10/11). Três coisas:
  //  - o prazo de 20 s começava ANTES de a tela ler a sessão de login; se a
  //    sessão demorava (aba aberta há horas, renovando o token), o prazo
  //    vencia antes de o pedido sair e a tela dizia "PODE ter sido criada"
  //    sem nada ter chegado ao servidor. Agora a sessão tem prazo próprio e,
  //    se ele vence, a tela diz que nada foi enviado;
  //  - o cadastro em si (empresa, usuário no Auth, perfil, acesso, funil)
  //    tem 60 s, não 20;
  //  - se mesmo assim a resposta se perde, a tela CONFERE sozinha se a
  //    empresa foi criada e, se foi, gera a senha do administrador (rota de
  //    "Nova senha" do Super Admin) — em vez de mandar recarregar e conferir.
  //    O servidor recusa cadastro repetido (mesmo CNPJ ou e-mail), então
  //    tentar de novo nunca duplica.
  var CRIAR_EMPRESA_PRAZO_MS = 60000;
  var SESSAO_PRAZO_MS = 10000;
  var CONFERIR_TENTATIVAS = 8;
  var CONFERIR_INTERVALO_MS = 4000;
  var USUARIOS_PRAZO_MS = 20000;
  var MSG_SEM_CONFIRMACAO = 'O servidor não respondeu e não consegui confirmar se a empresa foi criada. Recarregue a página e confira na lista: se ela não estiver lá, pode tentar de novo (o sistema não deixa duplicar).';

  // Valores reais de companies.status (supabase/migrations/0015_companies.sql
  // no repo do CRM) — sempre maiúsculo, check constraint no banco.
  var STATUS_LABELS = {
    ACTIVE: 'Ativa',
    TRIAL: 'Trial',
    SUSPENDED: 'Suspensa',
    CANCELLED: 'Cancelada',
    INACTIVE: 'Inativa'
  };
  var STATUS_OPTIONS = ['ACTIVE', 'TRIAL', 'SUSPENDED', 'CANCELLED', 'INACTIVE'];

  // Plano do Catálogo (Alain, 26/10): companies.plano_catalogo, migration 0058
  // do CRM. Básico = até 100 produtos, sem vídeo; PRO = até 250, vídeo de até
  // 15 s. Sem meio-termo (Alain, 26/10): toda empresa tem plano — as que
  // existiam passaram ao PRO no mesmo dia. '' (null no banco) só sobra se a
  // gravação do plano falhar no cadastro: aparece "Sem plano" e o seletor pede
  // a escolha, mas "Sem plano" não é opção de troca. Quem aplica a regra é o
  // Catálogo (server/planoDaEmpresa.ts); esta tela só grava.
  //
  // O PREMIUM ACABOU (Andryw, 19/11/2026): o PRO ganhou o pagamento online
  // (Pix e cartão pela InfinitePay) e o Premium saiu da tela. Liberado para
  // todo PRO, mas cada loja começa com o pagamento DESLIGADO: quem liga é o
  // lojista, na aba Pagamentos do Catálogo. O banco ainda aceita o valor
  // 'PREMIUM' (migration 0064 do CRM); quem estiver gravado assim aparece e
  // conta como PRO (`comoPlanoAtual`), como o Catálogo o lê.
  var PLANO_LABELS = { '': 'Sem plano', BASICO: 'Básico', PRO: 'PRO', EXPANSAO: 'Expansão' };
  var PLANO_OPTIONS = ['BASICO', 'PRO'];
  function comoPlanoAtual(valor) { return valor === 'PREMIUM' ? 'PRO' : valor; }

  // Plano do CRM (Alain, 22/11/2026): companies.plano_crm, migration 0065 do
  // CRM, mesmos valores ('BASICO' | 'PRO'). As empresas que já tinham o CRM
  // ficaram SEM plano (null) de propósito: quem escolhe é a equipe, aqui.
  //
  // Um plano por coluna; tudo o que lista, filtra, mostra e grava plano anda
  // por esta tabela. `noBanco` = false enquanto a coluna não existir (código
  // no ar antes da migration): a lista carrega como antes e a tela não oferece
  // o que não consegue gravar. Cada coluna degrada sozinha.
  // `servico` = services.key (0017) da linha de liga/desliga onde o seletor
  // do plano aparece, ao lado do botão.
  var PLANOS = {
    plano_catalogo: { nome: 'Catálogo', rotuloLista: 'Catálogo', servico: 'catalogo', noBanco: true, aviso: avisoPlanoCatalogo },
    plano_crm: { nome: 'CRM', rotuloLista: 'CRM', servico: 'crm', noBanco: true, aviso: avisoPlanoCrm, opcoes: ['BASICO', 'PRO', 'EXPANSAO'] }
  };
  var COLUNAS_PLANO = Object.keys(PLANOS);
  function planoNoBanco(coluna) { return PLANOS[coluna].noBanco; }
  function colunaDoServico(chave) {
    return COLUNAS_PLANO.filter(function (coluna) { return PLANOS[coluna].servico === chave; })[0];
  }

  // O que cada plano do CRM tem. Cópia da aba Ajustes > Planos do próprio CRM
  // (apps/web/src/CRM.jsx, `const [planos] = useState([`, ramo
  // web/planos-somente-leitura, 22/11/2026): mudou lá, muda aqui. Daqui saem
  // os cartões da seção Planos e o aviso da troca de plano.
  var PLANOS_CRM = {
    BASICO: {
      nome: 'Básico', preco: 149.99,
      desc: 'Para organizar o atendimento da loja',
      limites: ['2 pessoas', '1 número de WhatsApp', '1.000 contatos', '1 funil', '100 usos do Copiloto por mês'],
      recursos: [
        { t: 'Conversas do WhatsApp com filtros e etiquetas', on: true },
        { t: 'Respostas rápidas, Pix e produtos na conversa', on: true },
        { t: 'Vendas e números do Painel', on: true },
        { t: 'IA que responde o cliente', on: false },
        { t: 'Automações, chatbots e follow-up', on: false },
        { t: 'Parabéns e pedido de avaliação automáticos', on: false },
        { t: 'Setores, comissão, metas e desempenho da equipe', on: false },
        { t: 'Disparo em massa', on: false }
      ]
    },
    PRO: {
      nome: 'Pro', preco: 349.99,
      desc: 'Para vender mais com IA e automações',
      limites: ['4 pessoas', '1 número de WhatsApp (extra à parte)', 'Contatos e funis ilimitados', '1.500 respostas da IA aos clientes por mês', '1.000 usos do Copiloto e das ajudas da IA por mês'],
      recursos: [
        { t: 'Conversas do WhatsApp com filtros e etiquetas', on: true },
        { t: 'Respostas rápidas, Pix e produtos na conversa', on: true },
        { t: 'Vendas e números do Painel', on: true },
        { t: 'IA que responde o cliente', on: true },
        { t: 'Automações, chatbots e follow-up', on: true },
        { t: 'Parabéns e pedido de avaliação automáticos', on: true },
        { t: 'Setores, comissão, metas e desempenho da equipe', on: true },
        { t: 'Disparo em massa', on: true },
        { t: 'Várias lojas', on: false },
        { t: 'Auditor de qualidade do atendimento', on: false }
      ]
    },
    EXPANSAO: {
      nome: 'Expansão', preco: 649.99,
      desc: 'Para quem tem mais de uma loja ou número',
      limites: ['6 pessoas por loja', '2 lojas (extra à parte)', '1 número por loja + 1 extra na conta', '5.000 respostas da IA aos clientes por mês', '4.000 usos do Copiloto e das ajudas da IA por mês'],
      recursos: [
        { t: 'Conversas do WhatsApp com filtros e etiquetas', on: true },
        { t: 'Respostas rápidas, Pix e produtos na conversa', on: true },
        { t: 'Vendas e números do Painel', on: true },
        { t: 'IA que responde o cliente', on: true },
        { t: 'Automações, chatbots e follow-up', on: true },
        { t: 'Parabéns e pedido de avaliação automáticos', on: true },
        { t: 'Setores, comissão, metas e desempenho da equipe', on: true },
        { t: 'Disparo em massa', on: true },
        { t: 'Várias lojas', on: true },
        { t: 'Auditor de qualidade do atendimento', on: true },
        { t: 'Suporte prioritário', on: true }
      ]
    }
  };
  // O que a Cresce Forte libera a mais para uma empresa (companies.limite_*,
  // migrations 0089 e 0091 do CRM). Vazio = o número do plano. Quem cobra é a
  // API do CRM (apps/api/src/lib/planoCrm.js).
  var LIMITES_CRM = [
    { coluna: 'limite_atendentes', nome: 'Pessoas', max: 500, plano: { BASICO: 2, PRO: 4, EXPANSAO: 6 } },
    { coluna: 'limite_numeros', nome: 'Números', max: 50, plano: { BASICO: 1, PRO: 1, EXPANSAO: 1 } },
    { coluna: 'limite_lojas', nome: 'Lojas', max: 100, plano: { BASICO: 1, PRO: 1, EXPANSAO: 2 } },
    { coluna: 'limite_ia_cliente', nome: 'Respostas da IA/mês', max: 1000000, plano: { BASICO: 0, PRO: 1500, EXPANSAO: 5000 } },
    { coluna: 'limite_ia_equipe', nome: 'Copiloto/mês', max: 1000000, plano: { BASICO: 100, PRO: 1000, EXPANSAO: 4000 } }
  ];
  var COLUNAS_LIMITE = LIMITES_CRM.map(function (l) { return l.coluna; });
  var limitesNoBanco = false;
  function recursosCrm(plano, on) {
    return plano.recursos.filter(function (r) { return r.on === on; }).map(function (r) { return r.t; });
  }
  function precoCrm(plano) {
    return plano.preco.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) + '/mês';
  }
  // Rebaixando: o que o plano novo NÃO inclui. Subindo: o que o novo tem e o
  // atual não tinha. Sem plano antes: o plano novo inteiro.
  function avisoPlanoCrm(planoAtual, novo) {
    var n = PLANOS_CRM[novo];
    var a = PLANOS_CRM[planoAtual];
    if (!n) return '';
    var aviso = (a ? '\n\nOs extras liberados voltam aos números do plano novo. Pessoas, lojas e números que passarem do limite continuam até serem retirados.' : '') +
      '\n\nCRM ' + n.nome + ' (' + precoCrm(n) + '). Limites passam a: ' + n.limites.join(', ') + '.';
    if (a && n.preco < a.preco) {
      var perde = recursosCrm(n, false);
      if (perde.length) aviso += '\nPerde: ' + perde.join(', ') + '.';
    } else if (a) {
      var tinha = recursosCrm(a, true);
      var ganha = recursosCrm(n, true).filter(function (t) { return tinha.indexOf(t) < 0; });
      if (ganha.length) aviso += '\nGanha: ' + ganha.join(', ') + '.';
    } else {
      aviso += '\nInclui: ' + recursosCrm(n, true).join(', ') + '.';
      if (recursosCrm(n, false).length) aviso += '\nNão inclui: ' + recursosCrm(n, false).join(', ') + '.';
    }
    return aviso;
  }

  function avisoPlanoCatalogo(planoAtual, novo) {
    var aviso = '';
    if (novo === 'BASICO') {
      aviso += '\n\nNo Básico: até 100 produtos e sem vídeos (os vídeos já cadastrados saem da loja, mas ficam guardados).' +
        '\nSe a loja tiver mais de 100 produtos, os primeiros 100 cadastrados continuam na loja; os outros ficam salvos, ' +
        'bloqueados (em cinza) e fora da loja até ela excluir produtos ou voltar ao PRO.';
    }
    if (novo === 'PRO') {
      aviso += '\n\nNo PRO: até 250 produtos, vídeos de até 15 segundos, domínio próprio e o pagamento online ' +
        'na loja (Pix e cartão pela InfinitePay). O pagamento online começa desligado: quem liga é o lojista, ' +
        'na aba Pagamentos.';
    }
    if (planoAtual === 'PRO' && novo !== 'PRO') {
      aviso += '\n\nSaindo do PRO, a loja deixa de oferecer o pagamento online (Pix e cartão).';
    }
    return aviso;
  }

  // Domínio próprio da vitrine (Alain, 10/11): tabela "dominiosProprios" do
  // Catálogo (drizzle/0025), um domínio por loja, só vale no plano PRO (quem
  // aplica a regra é o Catálogo, server/dominioProprio.ts). Esta tela grava
  // direto pelo Supabase (policies *_dominiosproprios_platform, só PLATFORM).
  // false enquanto a tabela não existir: a linha do domínio não aparece.
  var dominiosNoBanco = false;
  var dominiosPorEmpresa = {};
  // Mesmo formato do CHECK da 0025 e de server/dominioProprio.ts.
  var FORMATO_DOMINIO = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

  function formatPlano(plano) {
    return PLANO_LABELS[plano || ''] || plano;
  }

  CresceForteAuth.requireRole('PLATFORM', { loginUrl: '/login/', fallbackUrl: '/app/' }).then(function (session) {
    if (!session) return; // already redirected to /login/ or /app/
    var emailEl = document.getElementById('user-email');
    var name = session.user.user_metadata && session.user.user_metadata.full_name;
    emailEl.textContent = name || session.user.email || '';
    document.getElementById('user-avatar').textContent = iniciais(name || session.user.email || 'Super Admin');
    loadCompanies();
  });

  // ---------------------------------------------------------------------
  // Desenho de 26/10 (pedido do Alain): barra lateral com Clientes e Planos,
  // lista com busca, filtro por plano e páginas de 8. Os dados e as ações são
  // os mesmos de antes; muda só como aparecem. A CSP do Cloudflare
  // (style-src 'self') não aceita style= nem element.style: toda aparência
  // vem de classes em admin-page.css / admin-shell.css.
  // ---------------------------------------------------------------------
  var POR_PAGINA = 8;
  var todasEmpresas = [];
  var pagina = 1;
  // Empresas com os detalhes abertos: sobrevivem ao recarregar a lista (trocar
  // status ou plano recarrega tudo) para o painel não fechar na cara de quem
  // acabou de mexer nele.
  var abertas = {};
  var buscaEl = document.getElementById('busca-empresa');
  var filtroPlanoEl = document.getElementById('filtro-plano');
  // Um filtro por plano; '' = todos, 'SEM' = sem plano escolhido.
  PLANOS.plano_catalogo.filtroEl = filtroPlanoEl;
  PLANOS.plano_crm.filtroEl = document.getElementById('filtro-plano-crm');
  var paginacaoEl = document.getElementById('paginacao');
  var paginacaoInfoEl = document.getElementById('paginacao-info');
  var paginacaoBotoesEl = document.getElementById('paginacao-botoes');

  function iniciais(nome) {
    var partes = String(nome || '').replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
    var a = partes[0] ? partes[0][0] : '?';
    var b = partes.length > 1 ? partes[partes.length - 1][0] : (partes[0] && partes[0][1]) || '';
    return (a + b).toUpperCase();
  }
  // Cor do avatar fixa por empresa (o id não muda), em 8 classes de CSS.
  function corDoAvatar(id) {
    var h = 0;
    String(id).split('').forEach(function (c) { h = (h * 31 + c.charCodeAt(0)) >>> 0; });
    return 'sa-av-' + (h % 8);
  }
  function semAcento(t) {
    return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  }

  buscaEl.addEventListener('input', function () { pagina = 1; renderLista(); });
  COLUNAS_PLANO.forEach(function (coluna) {
    PLANOS[coluna].filtroEl.addEventListener('change', function () { pagina = 1; renderLista(); });
  });

  // Seções da barra lateral.
  var secoes = { clientes: document.getElementById('secao-clientes'), planos: document.getElementById('secao-planos') };
  Array.prototype.forEach.call(document.querySelectorAll('.sa-nav-item'), function (botao) {
    botao.addEventListener('click', function () {
      var alvo = botao.getAttribute('data-secao');
      Object.keys(secoes).forEach(function (k) { secoes[k].hidden = k !== alvo; });
      Array.prototype.forEach.call(document.querySelectorAll('.sa-nav-item'), function (b) {
        var ativo = b === botao;
        b.classList.toggle('sa-nav-ativo', ativo);
        if (ativo) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
      });
    });
  });

  // Cartões do CRM: montados de PLANOS_CRM (mesma fonte do aviso de troca).
  var cartoesCrmEl = document.getElementById('planos-crm');
  function cartaoCrm(titulo, classe, idConta, plano) {
    var card = document.createElement('article');
    card.className = 'sa-plano-card' + (classe ? ' ' + classe : '');
    var h = document.createElement('h2');
    h.textContent = titulo;
    card.appendChild(h);
    var linha = document.createElement('p');
    linha.className = 'sa-plano-preco';
    card.appendChild(linha);
    if (plano) {
      linha.textContent = precoCrm(plano) + ' \u2014 ' + plano.desc;
      [['Limites', plano.limites], ['Inclui', recursosCrm(plano, true)], ['Não inclui', recursosCrm(plano, false)]].forEach(function (bloco) {
        if (!bloco[1].length) return;
        var sub = document.createElement('p');
        sub.className = 'sa-plano-sub';
        sub.textContent = bloco[0];
        card.appendChild(sub);
        var ul = document.createElement('ul');
        bloco[1].forEach(function (t) {
          var li = document.createElement('li');
          li.textContent = t;
          ul.appendChild(li);
        });
        card.appendChild(ul);
      });
    } else {
      linha.textContent = 'Empresas ainda sem plano do CRM: escolha na lista de clientes, na linha do CRM.';
    }
    var conta = document.createElement('p');
    conta.className = 'sa-plano-conta';
    conta.id = idConta;
    conta.textContent = '\u2014';
    card.appendChild(conta);
    return card;
  }
  if (cartoesCrmEl) {
    cartoesCrmEl.appendChild(cartaoCrm('CRM ' + PLANOS_CRM.BASICO.nome, '', 'conta-crm-basico', PLANOS_CRM.BASICO));
    cartoesCrmEl.appendChild(cartaoCrm('CRM ' + PLANOS_CRM.PRO.nome, 'sa-plano-pro', 'conta-crm-pro', PLANOS_CRM.PRO));
    cartoesCrmEl.appendChild(cartaoCrm('CRM ' + PLANOS_CRM.EXPANSAO.nome, '', 'conta-crm-expansao', PLANOS_CRM.EXPANSAO));
    cartoesCrmEl.appendChild(cartaoCrm('CRM sem plano', 'sa-plano-sem', 'conta-crm-sem', null));
  }

  function atualizaContagemDePlanos() {
    var frase = function (n) { return n === 1 ? '1 empresa neste plano' : n + ' empresas neste plano'; };
    function contar(coluna) {
      var conta = { BASICO: 0, PRO: 0, EXPANSAO: 0, SEM: 0 };
      todasEmpresas.forEach(function (c) {
        if (!c[coluna]) conta.SEM += 1;
        else if (conta[c[coluna]] !== undefined) conta[c[coluna]] += 1;
      });
      return conta;
    }
    function escreve(id, coluna, texto) {
      var el = document.getElementById(id);
      if (el) el.textContent = planoNoBanco(coluna) ? texto : '\u2014';
    }
    var cat = contar('plano_catalogo');
    escreve('conta-basico', 'plano_catalogo', frase(cat.BASICO));
    escreve('conta-pro', 'plano_catalogo', frase(cat.PRO));
    // "Sem plano" do CRM conta toda empresa sem plano_crm, com o CRM ligado
    // ou não (a lista não carrega company_services).
    var crm = contar('plano_crm');
    escreve('conta-crm-basico', 'plano_crm', frase(crm.BASICO));
    escreve('conta-crm-pro', 'plano_crm', frase(crm.PRO));
    escreve('conta-crm-expansao', 'plano_crm', frase(crm.EXPANSAO));
    escreve('conta-crm-sem', 'plano_crm', crm.SEM === 1 ? '1 empresa' : crm.SEM + ' empresas');
  }

  function passaNosFiltrosDePlano(c) {
    return COLUNAS_PLANO.every(function (coluna) {
      var filtro = planoNoBanco(coluna) ? PLANOS[coluna].filtroEl.value : '';
      if (!filtro) return true;
      return filtro === 'SEM' ? !c[coluna] : c[coluna] === filtro;
    });
  }

  function renderLista() {
    var termo = semAcento(buscaEl.value.trim());
    var lista = todasEmpresas.filter(function (c) {
      if (!passaNosFiltrosDePlano(c)) return false;
      if (!termo) return true;
      return semAcento(c.trade_name).indexOf(termo) >= 0 || semAcento(c.legal_name).indexOf(termo) >= 0 ||
        !!(c.loja && c.loja.grupoNome && semAcento(c.loja.grupoNome).indexOf(termo) >= 0);
    });

    companiesListEl.innerHTML = '';
    if (!todasEmpresas.length) {
      companiesListEl.innerHTML = '<p class="cf-loading">Nenhuma empresa cadastrada ainda.</p>';
      paginacaoEl.hidden = true;
      return;
    }
    if (!lista.length) {
      companiesListEl.innerHTML = '<p class="cf-loading">Nenhuma empresa encontrada com esse filtro.</p>';
      paginacaoEl.hidden = true;
      return;
    }

    var paginas = Math.max(1, Math.ceil(lista.length / POR_PAGINA));
    if (pagina > paginas) pagina = paginas;
    var inicio = (pagina - 1) * POR_PAGINA;
    var daPagina = lista.slice(inicio, inicio + POR_PAGINA);
    daPagina.forEach(function (company) {
      companiesListEl.appendChild(buildCompanyRow(company));
    });

    paginacaoEl.hidden = false;
    paginacaoInfoEl.textContent = 'Mostrando ' + (inicio + 1) + '\u2013' + (inicio + daPagina.length) + ' de ' + lista.length +
      (lista.length === 1 ? ' cliente' : ' clientes');
    paginacaoBotoesEl.innerHTML = '';
    function botaoPagina(rotulo, alvo, opcoes) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'sa-pag-btn' + (opcoes.atual ? ' sa-pag-atual' : '');
      b.textContent = rotulo;
      b.setAttribute('aria-label', opcoes.aria || ('Página ' + alvo));
      if (opcoes.atual) b.setAttribute('aria-current', 'page');
      b.disabled = !!opcoes.desabilitado;
      b.addEventListener('click', function () { pagina = alvo; renderLista(); });
      paginacaoBotoesEl.appendChild(b);
    }
    botaoPagina('\u2039', pagina - 1, { aria: 'Página anterior', desabilitado: pagina === 1 });
    for (var n = 1; n <= paginas; n++) botaoPagina(String(n), n, { atual: n === pagina });
    botaoPagina('\u203a', pagina + 1, { aria: 'Próxima página', desabilitado: pagina === paginas });
  }

  document.getElementById('logout-btn').addEventListener('click', function () {
    CresceForteAuth.logout('/login/');
  });

  function formatStatus(status) {
    return STATUS_LABELS[status] || status || '—';
  }

  async function loadCompanies() {
    companiesListEl.innerHTML = '<p class="cf-loading">Carregando empresas...</p>';

    var dominiosCarregados = carregaDominios();
    var lojasCarregadas = carregaLojas();
    // 42703 = coluna inexistente (a migration 0058 ou a 0065 ainda não rodou):
    // tira da consulta a coluna que faltou (o PostgREST a nomeia na mensagem;
    // sem nome, tira todas as de plano) e carrega a lista sem aquela parte,
    // em vez de quebrar a tela.
    var colunas = COLUNAS_PLANO.concat(COLUNAS_LIMITE);
    var result;
    for (;;) {
      result = await supabase
        .from('companies')
        .select(['id', 'legal_name', 'trade_name', 'status'].concat(colunas).join(', '))
        .order('trade_name', { ascending: true });
      if (!result.error || result.error.code !== '42703' || !colunas.length) break;
      var mensagem = String(result.error.message || '');
      var faltou = colunas.filter(function (coluna) { return mensagem.indexOf(coluna) >= 0; });
      // Faltou um limite: a 0091 não está no banco, saem todos de uma vez.
      if (faltou.some(function (coluna) { return COLUNAS_LIMITE.indexOf(coluna) >= 0; })) faltou = COLUNAS_LIMITE;
      colunas = faltou.length ? colunas.filter(function (coluna) { return faltou.indexOf(coluna) < 0; }) : [];
    }
    if (!result.error) {
      limitesNoBanco = COLUNAS_LIMITE.every(function (coluna) { return colunas.indexOf(coluna) >= 0; });
      COLUNAS_PLANO.forEach(function (coluna) { PLANOS[coluna].noBanco = colunas.indexOf(coluna) >= 0; });
    }
    atualizaCampoDePlano();

    if (result.error) {
      console.error('Erro ao carregar empresas:', result.error);
      companiesListEl.innerHTML = '<p class="cf-error-text">Não foi possível carregar as empresas. Tente recarregar a página.</p>';
      return;
    }

    await dominiosCarregados;
    var lojas = await lojasCarregadas;
    todasEmpresas = (result.data || []).map(function (c) {
      c.plano_catalogo = comoPlanoAtual(c.plano_catalogo);
      c.loja = lojas[c.id] || null;
      return c;
    });
    COLUNAS_PLANO.forEach(function (coluna) { PLANOS[coluna].filtroEl.parentNode.hidden = !planoNoBanco(coluna); });
    atualizaContagemDePlanos();
    renderLista();
  }

  function buildCompanyRow(company) {
    var row = document.createElement('div');
    row.className = 'cf-company-row sa-row';
    var nomeEmpresa = company.trade_name || company.legal_name || 'Empresa sem nome';

    // Cabeçalho: a linha inteira é o botão que abre os detalhes.
    var head = document.createElement('button');
    head.type = 'button';
    head.className = 'sa-row-head';

    var avatar = document.createElement('span');
    avatar.className = 'sa-avatar ' + corDoAvatar(company.id);
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = iniciais(nomeEmpresa);
    head.appendChild(avatar);

    var info = document.createElement('span');
    info.className = 'cf-company-info sa-row-info';
    var nameEl = document.createElement('span');
    nameEl.className = 'cf-company-name';
    nameEl.textContent = nomeEmpresa;
    info.appendChild(nameEl);
    var legalEl = document.createElement('span');
    legalEl.className = 'cf-company-legal';
    legalEl.textContent = company.legal_name && company.legal_name !== company.trade_name ? company.legal_name : '\u2014';
    info.appendChild(legalEl);
    // Várias lojas do mesmo dono: em que grupo a empresa está.
    if (company.loja && company.loja.grupoId) {
      var grupoEl = document.createElement('span');
      grupoEl.className = 'cf-company-legal';
      grupoEl.textContent = 'Grupo ' + (company.loja.grupoNome || 'sem nome') + ' · ' +
        (company.loja.principal ? 'loja principal' : 'loja extra');
      info.appendChild(grupoEl);
    }
    head.appendChild(info);

    var pill = document.createElement('span');
    pill.className = 'sa-pill sa-pill-' + String(company.status || 'NONE').toLowerCase();
    pill.textContent = formatStatus(company.status);
    if (company.loja && company.loja.lojaPendente) {
      pill.className = 'sa-pill sa-pill-suspended';
      pill.textContent = 'Aguardando liberação · adicional';
    }
    head.appendChild(pill);

    // Uma célula só (a grade do cabeçalho tem 5 colunas), uma linha por plano.
    var colunasNoBanco = COLUNAS_PLANO.filter(planoNoBanco);
    if (colunasNoBanco.length) {
      var planoTxt = document.createElement('span');
      planoTxt.className = 'sa-row-plano';
      colunasNoBanco.forEach(function (coluna) {
        var item = document.createElement('span');
        item.className = 'sa-row-plano-item';
        if (company[coluna]) {
          item.appendChild(document.createTextNode(PLANOS[coluna].rotuloLista + ' '));
          var forte = document.createElement('strong');
          forte.textContent = formatPlano(company[coluna]);
          item.appendChild(forte);
        } else {
          item.textContent = PLANOS[coluna].rotuloLista + ' sem plano';
          item.className += ' sa-row-sem-plano';
        }
        planoTxt.appendChild(item);
      });
      head.appendChild(planoTxt);
    }

    var chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chevron.setAttribute('viewBox', '0 0 24 24');
    chevron.setAttribute('class', 'sa-chevron');
    chevron.setAttribute('aria-hidden', 'true');
    var seta = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    seta.setAttribute('d', 'm9 6 6 6-6 6');
    chevron.appendChild(seta);
    head.appendChild(chevron);
    row.appendChild(head);

    // Detalhes: status, plano, serviços e usuários (o antigo "Gerenciar").
    var main = document.createElement('div');
    main.className = 'cf-company-main sa-row-controles';

    var statusRow = document.createElement('div');
    statusRow.className = 'cf-status-row';

    var statusRotulo = document.createElement('span');
    statusRotulo.className = 'cf-plano-rotulo';
    statusRotulo.textContent = 'Status';
    statusRow.appendChild(statusRotulo);

    var statusSelect = document.createElement('select');
    statusSelect.className = 'cf-status-select';
    var companyLabel = company.trade_name || company.legal_name || 'empresa sem nome';
    statusSelect.title = 'Alterar status da empresa';
    statusSelect.setAttribute('aria-label', 'Status de ' + companyLabel);
    STATUS_OPTIONS.forEach(function (value) {
      var opt = document.createElement('option');
      opt.value = value;
      opt.textContent = formatStatus(value);
      if (value === company.status) opt.selected = true;
      statusSelect.appendChild(opt);
    });

    var statusMsg = document.createElement('span');
    statusMsg.className = 'cf-status-msg';
    statusMsg.setAttribute('role', 'status');
    statusMsg.setAttribute('aria-live', 'polite');
    statusMsg.hidden = true;

    statusSelect.addEventListener('change', function () {
      var novoStatus = statusSelect.value;
      var statusAnterior = company.status;

      statusSelect.disabled = true;
      statusMsg.hidden = true;

      supabase
        .from('companies')
        .update({ status: novoStatus })
        .eq('id', company.id)
        .select('id')
        .then(function (result) {
          // .select() força o PostgREST a devolver as linhas afetadas — sem
          // isso, uma RLS que bloqueia o update silenciosamente responde
          // 204/error:null (0 linhas mudadas), e a tela mostraria "salvo"
          // sem ter salvo nada.
          if (result.error || !result.data || !result.data.length) {
            console.error('Erro ao atualizar status da empresa:', result.error || 'nenhuma linha afetada (RLS?)');
            statusSelect.value = statusAnterior;
            statusSelect.disabled = false;
            statusMsg.textContent = 'Erro ao salvar. Tente novamente.';
            statusMsg.className = 'cf-status-msg cf-status-msg-error';
            statusMsg.hidden = false;
            return;
          }
          company.status = novoStatus;
          // Recarrega a lista inteira: é o jeito mais simples de manter o
          // badge, o select e a ordenação (por trade_name) sempre
          // consistentes com o que está no banco.
          loadCompanies();
        });
    });

    statusRow.appendChild(statusSelect);
    statusRow.appendChild(statusMsg);
    main.appendChild(statusRow);
    if (company.loja && company.loja.lojaPendente) main.appendChild(buildLiberarLojaRow(company, companyLabel));

    // Os seletores de plano ficam na linha de cada serviço (buildServiceToggleRow).
    if (planoNoBanco('plano_catalogo') && dominiosNoBanco) main.appendChild(buildDominioRow(company, companyLabel));

    var detalhes = document.createElement('div');
    detalhes.className = 'sa-row-details';
    detalhes.id = 'detalhes-' + company.id;
    detalhes.hidden = true;
    detalhes.appendChild(main);

    var panel = document.createElement('div');
    panel.className = 'cf-company-services';
    panel.id = 'services-panel-' + company.id;
    panel.setAttribute('aria-live', 'polite');
    detalhes.appendChild(panel);
    row.appendChild(detalhes);

    head.setAttribute('aria-expanded', 'false');
    head.setAttribute('aria-controls', detalhes.id);

    // `loaded` só vira true quando a carga DEU CERTO. Marcando antes, uma falha
    // de rede deixava o painel preso em "Não foi possível carregar os serviços":
    // fechar e reabrir não tentava de novo, e só recarregar a página inteira
    // resolvia. `carregando` evita que dois cliques rápidos disparem duas cargas.
    var loaded = false;
    var carregando = false;
    function abre(mostrar) {
      detalhes.hidden = !mostrar;
      row.classList.toggle('sa-row-aberta', mostrar);
      head.setAttribute('aria-expanded', String(mostrar));
      if (mostrar) abertas[company.id] = true; else delete abertas[company.id];
      if (mostrar && !loaded && !carregando) {
        carregando = true;
        loadServicesForCompany(company, panel).then(function (ok) {
          carregando = false;
          loaded = !!ok;
        });
      }
    }
    head.addEventListener('click', function () { abre(detalhes.hidden); });
    if (abertas[company.id]) abre(true);

    return row;
  }

  // Plano da empresa numa coluna (plano_catalogo ou plano_crm, ver PLANOS):
  // selo com o plano atual + seletor para trocar (Básico <-> PRO). Mesmo jeito
  // do status: grava direto pelo Supabase (policy upd_companies_platform) e
  // recarrega a lista.
  function buildPlanoRow(company, companyLabel, coluna) {
    var cfg = PLANOS[coluna];
    var planoAtual = company[coluna] || '';

    var row = document.createElement('div');
    row.className = 'cf-status-row cf-plano-row';

    var rotulo = document.createElement('span');
    rotulo.className = 'cf-plano-rotulo';
    rotulo.textContent = 'Plano do ' + cfg.nome;
    row.appendChild(rotulo);

    var select = document.createElement('select');
    select.className = 'cf-status-select';
    select.title = 'Alterar o plano do ' + cfg.nome;
    select.setAttribute('aria-label', 'Plano do ' + cfg.nome + ' de ' + companyLabel);
    if (!planoAtual) {
      // Empresa sem plano: o seletor mostra o pedido de escolha, que não se
      // pode escolher de volta.
      var escolha = document.createElement('option');
      escolha.value = '';
      escolha.textContent = 'Escolha o plano';
      escolha.disabled = true;
      escolha.selected = true;
      select.appendChild(escolha);
    }
    (cfg.opcoes || PLANO_OPTIONS).forEach(function (value) {
      var opt = document.createElement('option');
      opt.value = value;
      opt.textContent = formatPlano(value);
      if (value === planoAtual) opt.selected = true;
      select.appendChild(opt);
    });
    row.appendChild(select);

    var msg = document.createElement('span');
    msg.className = 'cf-status-msg';
    msg.setAttribute('role', 'status');
    msg.setAttribute('aria-live', 'polite');
    msg.hidden = true;
    row.appendChild(msg);

    select.addEventListener('change', function () {
      var novo = select.value;
      // O plano decide o que o cliente pode usar: um clique errado no seletor
      // não pode valer sem confirmação.
      var aviso = 'Mudar o plano do ' + cfg.nome + ' de ' + companyLabel + ' de "' + formatPlano(planoAtual) +
        '" para "' + formatPlano(novo) + '"?' + (cfg.aviso ? cfg.aviso(planoAtual, novo) : '');
      if (!window.confirm(aviso)) {
        select.value = planoAtual;
        return;
      }

      select.disabled = true;
      msg.hidden = true;
      var mudanca = {};
      mudanca[coluna] = novo || null;
      supabase
        .from('companies')
        .update(mudanca)
        .eq('id', company.id)
        .select('id, ' + coluna)
        .then(function (result) {
          // Mesma razão do status: sem linha devolvida, a RLS barrou em silêncio.
          if (result.error || !result.data || !result.data.length) {
            console.error('Erro ao atualizar o plano do ' + cfg.nome + ' da empresa:', result.error || 'nenhuma linha afetada (RLS?)');
            select.value = planoAtual;
            select.disabled = false;
            // 23514 = a trava de valores do banco recusou: o plano é novo e a
            // migration que o aceita ainda não foi aplicada.
            msg.textContent = result.error && result.error.code === '23514'
              ? 'O banco ainda não aceita o plano ' + formatPlano(novo) + '. Nada foi alterado.'
              : 'Erro ao salvar. Tente novamente.';
            msg.className = 'cf-status-msg cf-status-msg-error';
            msg.hidden = false;
            return;
          }
          company[coluna] = result.data[0][coluna];
          loadCompanies();
        });
    });

    return row;
  }

  // Extras do CRM: um campo por limite, um Salvar. Campo vazio volta ao plano.
  function buildLimitesRow(company, companyLabel) {
    var form = document.createElement('form');
    form.className = 'cf-plano-row cf-limites-row';
    var titulo = document.createElement('span');
    titulo.className = 'cf-plano-rotulo';
    titulo.textContent = 'Extras liberados (vazio = o do plano)';
    form.appendChild(titulo);
    var campos = LIMITES_CRM.map(function (l) {
      var rotulo = document.createElement('label');
      rotulo.className = 'cf-limite';
      rotulo.textContent = l.nome;
      var campo = document.createElement('input');
      campo.type = 'number';
      campo.min = l.coluna.indexOf('limite_ia') === 0 ? '0' : '1';
      campo.max = String(l.max);
      campo.step = '1';
      campo.value = company[l.coluna] == null ? '' : String(company[l.coluna]);
      var doPlano = l.plano[company.plano_crm];
      campo.placeholder = doPlano == null ? '—' : String(doPlano);
      campo.setAttribute('aria-label', l.nome + ' liberados para ' + companyLabel);
      rotulo.appendChild(campo);
      form.appendChild(rotulo);
      return campo;
    });
    var salvar = document.createElement('button');
    salvar.type = 'submit';
    salvar.className = 'cf-status-select';
    salvar.textContent = 'Salvar extras';
    form.appendChild(salvar);
    var msg = document.createElement('span');
    msg.className = 'cf-status-msg';
    msg.setAttribute('role', 'status');
    msg.setAttribute('aria-live', 'polite');
    msg.hidden = true;
    form.appendChild(msg);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var mudanca = {}, frases = [];
      LIMITES_CRM.forEach(function (l, i) {
        var novo = campos[i].value === '' ? null : Number(campos[i].value);
        if (novo === (company[l.coluna] == null ? null : company[l.coluna])) return;
        mudanca[l.coluna] = novo;
        frases.push(l.nome + ': ' + (novo == null ? 'o do plano' : novo.toLocaleString('pt-BR')));
      });
      if (!frases.length) return;
      if (!window.confirm('Mudar os extras de ' + companyLabel + '?\n\n' + frases.join('\n'))) return;
      salvar.disabled = true;
      supabase.from('companies').update(mudanca).eq('id', company.id).select('id').then(function (result) {
        salvar.disabled = false;
        var falhou = result.error || !result.data || !result.data.length; // sem linha = a RLS barrou calada
        if (falhou) console.error('Erro ao gravar os extras do CRM:', result.error || 'nenhuma linha afetada (RLS?)');
        else Object.keys(mudanca).forEach(function (k) { company[k] = mudanca[k]; });
        msg.textContent = falhou ? 'Erro ao salvar. Nada foi alterado.' : 'Salvo. Vale em até 1 minuto.';
        msg.className = 'cf-status-msg ' + (falhou ? 'cf-status-msg-error' : 'cf-status-msg-ok');
        msg.hidden = false;
      });
    });
    return form;
  }

  // Várias lojas do mesmo dono (fase 3): grupo e "aguardando liberação" vêm
  // da API do CRM (GET /plataforma/empresas), casados por id com a lista do
  // Supabase. Falhou, demorou ou o banco ainda não tem grupos: {} e a lista
  // fica exatamente como era.
  var LOJAS_PRAZO_MS = 8000;
  async function carregaLojas() {
    try {
      var sessao = await supabase.auth.getSession();
      var token = sessao.data && sessao.data.session && sessao.data.session.access_token;
      if (!token) return {};
      var res = await Promise.race([
        fetch(PLATFORM_API_BASE + '/plataforma/empresas', { headers: { 'Authorization': 'Bearer ' + token } }),
        new Promise(function (_, falha) { setTimeout(function () { falha(new Error('prazo')); }, LOJAS_PRAZO_MS); })
      ]);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var corpo = await res.json();
      var mapa = {};
      ((corpo && corpo.dados) || []).forEach(function (e) { mapa[e.id] = e; });
      return mapa;
    } catch (erro) {
      console.warn('Grupos de lojas indisponíveis nesta tela:', (erro && erro.message) || 'sem detalhe');
      return {};
    }
  }

  function buildLiberarLojaRow(company, companyLabel) {
    var linha = document.createElement('div');
    linha.className = 'cf-status-row';
    var botao = document.createElement('button');
    botao.type = 'button';
    botao.className = 'cf-primary-btn cf-btn-sm';
    botao.textContent = 'Liberar loja';
    var msg = document.createElement('span');
    msg.className = 'cf-status-msg';
    msg.setAttribute('role', 'status');
    msg.setAttribute('aria-live', 'polite');
    msg.hidden = true;
    botao.addEventListener('click', function () {
      if (!window.confirm('Liberar a loja ' + companyLabel + '? Lembre de cobrar o adicional.')) return;
      botao.disabled = true;
      msg.hidden = true;
      supabase.auth.getSession()
        .then(function (sessao) {
          var token = sessao.data && sessao.data.session && sessao.data.session.access_token;
          if (!token) throw new Error('Sessão expirada. Recarregue a página e faça login novamente.');
          return fetch(PLATFORM_API_BASE + '/plataforma/empresas/' + encodeURIComponent(company.id) + '/liberar-loja', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + token }
          });
        })
        .then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (corpo) {
            if (!res.ok) throw new Error((corpo.erro && corpo.erro.mensagem) || ('Falha ao liberar a loja (HTTP ' + res.status + ').'));
            loadCompanies();
          });
        })
        .catch(function (erro) {
          botao.disabled = false;
          // Queda de rede (TypeError do fetch): a liberação pode ter chegado ao
          // servidor. Liberar de novo é seguro (responde loja_nao_pendente).
          msg.textContent = erro instanceof TypeError
            ? 'Não consegui falar com o servidor. Recarregue a página e confira se a loja já foi liberada.'
            : (erro.message || 'Não foi possível liberar a loja.');
          msg.className = 'cf-status-msg cf-status-msg-error';
          msg.hidden = false;
        });
    });
    linha.appendChild(botao);
    linha.appendChild(msg);
    return linha;
  }

  // Lê os domínios de todas as empresas de uma vez (são poucos). Qualquer erro
  // (tabela ainda não criada, sem acesso) esconde a linha do domínio em vez de
  // quebrar a lista. Só o código do erro vai ao console, nunca o texto do banco.
  async function carregaDominios() {
    try {
      var r = await supabase.from('dominiosProprios').select('companyId, hostname, ativo');
      if (r.error) throw r.error;
      var mapa = {};
      (r.data || []).forEach(function (d) { mapa[d.companyId] = d; });
      dominiosPorEmpresa = mapa;
      dominiosNoBanco = true;
    } catch (erro) {
      console.warn('Domínio próprio indisponível nesta tela:', (erro && erro.code) || 'sem código');
      dominiosPorEmpresa = {};
      dominiosNoBanco = false;
    }
  }

  // O que se cola costuma vir com https://, barra no fim ou caminho: fica só o
  // endereço, minúsculo, como o banco guarda.
  function normalizaDominio(texto) {
    var h = String(texto || '').trim().toLowerCase();
    h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    h = h.split(/[\/?#]/)[0];
    return h.replace(/:\d+$/, '').replace(/\.$/, '');
  }

  function erroDoDominio(h) {
    if (!h) return 'Digite o domínio, por exemplo www.lojadocliente.com.br.';
    if (h.length > 253 || !FORMATO_DOMINIO.test(h)) {
      return 'Domínio inválido. Use só o endereço, sem acento, por exemplo www.lojadocliente.com.br.';
    }
    if (h === 'cresceforte.com' || /\.cresceforte\.com$/.test(h)) {
      return 'Esse endereço já é da Cresce Forte. Aqui vai o domínio que o cliente comprou.';
    }
    return '';
  }

  // Domínio próprio da vitrine (Alain, 10/11). O Alain cadastra aqui depois de
  // o cliente pagar e liga quando o domínio estiver Ativo no Cloudflare. Fora
  // do PRO a vitrine não abre no domínio (regra do Catálogo); a
  // linha só mostra o aviso e o que estiver guardado.
  function buildDominioRow(company, companyLabel) {
    var atual = dominiosPorEmpresa[company.id] || null;

    var row = document.createElement('div');
    row.className = 'cf-status-row cf-plano-row cf-dominio-row';

    var rotulo = document.createElement('span');
    rotulo.className = 'cf-plano-rotulo';
    rotulo.textContent = 'Domínio próprio';
    row.appendChild(rotulo);

    if (company.plano_catalogo !== 'PRO') {
      var fora = document.createElement('span');
      fora.className = 'cf-dominio-fora';
      fora.textContent = atual
        ? atual.hostname + ' (guardado: só abre a loja se ela voltar ao plano PRO)'
        : 'Só no plano PRO.';
      row.appendChild(fora);
      return row;
    }

    var idCampo = 'dominio-' + company.id;
    var input = document.createElement('input');
    input.type = 'text';
    input.id = idCampo;
    input.className = 'cf-dominio-input';
    input.inputMode = 'url';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = 'www.lojadocliente.com.br';
    input.value = atual ? atual.hostname : '';
    input.setAttribute('aria-label', 'Domínio próprio da vitrine de ' + companyLabel);
    row.appendChild(input);

    var ligadoRotulo = document.createElement('label');
    ligadoRotulo.className = 'cf-dominio-ligado';
    var ligado = document.createElement('input');
    ligado.type = 'checkbox';
    ligado.id = 'dominio-ligado-' + company.id;
    ligado.checked = !!(atual && atual.ativo);
    ligadoRotulo.appendChild(ligado);
    ligadoRotulo.appendChild(document.createTextNode(' Ligado'));
    row.appendChild(ligadoRotulo);

    var salvar = document.createElement('button');
    salvar.type = 'button';
    salvar.className = 'cf-primary-btn cf-btn-sm';
    salvar.textContent = 'Salvar';
    row.appendChild(salvar);

    var remover = null;
    if (atual) {
      remover = document.createElement('button');
      remover.type = 'button';
      remover.className = 'cf-secondary-btn cf-btn-sm cf-btn-danger';
      remover.textContent = 'Remover';
      row.appendChild(remover);
    }

    var msg = document.createElement('span');
    msg.className = 'cf-status-msg';
    msg.setAttribute('role', 'status');
    msg.setAttribute('aria-live', 'polite');
    msg.hidden = true;
    row.appendChild(msg);

    var ajuda = document.createElement('p');
    ajuda.className = 'cf-dominio-ajuda';
    ajuda.textContent = 'Antes de ligar: o domínio cadastrado no Cloudflare (Custom Hostnames) e aparecendo como Ativo, ' +
      'e o cliente com o CNAME do www apontando para lojas.cresceforte.com. ' +
      'O endereço catalogo….cresceforte.com da loja continua abrindo.';
    row.appendChild(ajuda);

    function mostra(texto, ok) {
      msg.textContent = texto;
      msg.className = 'cf-status-msg ' + (ok ? 'cf-status-msg-ok' : 'cf-status-msg-error');
      msg.hidden = false;
    }
    function trava(sim) {
      input.disabled = sim;
      ligado.disabled = sim;
      salvar.disabled = sim;
      if (remover) remover.disabled = sim;
    }

    salvar.addEventListener('click', function () {
      var h = normalizaDominio(input.value);
      var erro = erroDoDominio(h);
      if (erro) { mostra(erro, false); input.focus(); return; }
      input.value = h;
      var ligar = ligado.checked;
      // Ligar põe a vitrine no ar naquele endereço: um clique errado não vale
      // sem confirmação. Trocar o domínio de uma loja já ligada também.
      if (ligar && !(atual && atual.ativo && atual.hostname === h)) {
        var aviso = 'Ligar ' + h + ' para ' + companyLabel + '?\n\nA vitrine passa a abrir nesse endereço. ' +
          'Confira antes que o domínio está Ativo no Cloudflare.';
        if (!window.confirm(aviso)) return;
      }
      trava(true);
      msg.hidden = true;
      supabase
        .from('dominiosProprios')
        .upsert({ companyId: company.id, hostname: h, ativo: ligar }, { onConflict: 'companyId' })
        .select('companyId, hostname, ativo')
        .then(function (result) {
          // Sem linha devolvida, a RLS barrou em silêncio (mesma razão do status).
          if (result.error || !result.data || !result.data.length) {
            var codigo = result.error && result.error.code;
            console.error('Erro ao salvar o domínio próprio:', codigo || 'nenhuma linha afetada (RLS?)');
            trava(false);
            mostra(codigo === '23505' ? 'Esse domínio já está cadastrado em outra loja.'
              : codigo === '23514' ? 'Domínio inválido.'
              : 'Erro ao salvar. Tente novamente.', false);
            return;
          }
          dominiosPorEmpresa[company.id] = result.data[0];
          loadCompanies();
        });
    });

    if (remover) {
      remover.addEventListener('click', function () {
        var aviso = 'Remover o domínio ' + atual.hostname + ' de ' + companyLabel + '?\n\n' +
          'A vitrine para de abrir nesse endereço. O catalogo….cresceforte.com da loja continua abrindo.';
        if (!window.confirm(aviso)) return;
        trava(true);
        msg.hidden = true;
        supabase
          .from('dominiosProprios')
          .delete()
          .eq('companyId', company.id)
          .select('companyId')
          .then(function (result) {
            if (result.error || !result.data || !result.data.length) {
              console.error('Erro ao remover o domínio próprio:', (result.error && result.error.code) || 'nenhuma linha afetada (RLS?)');
              trava(false);
              mostra('Erro ao remover. Tente novamente.', false);
              return;
            }
            delete dominiosPorEmpresa[company.id];
            loadCompanies();
          });
      });
    }

    return row;
  }

  async function loadServicesForCompany(company, panel) {
    var companyId = company.id;
    panel.innerHTML = '<p class="cf-loading">Carregando serviços...</p>';

    var servicesResult = await supabase
      .from('services')
      .select('id, key, name')
      .order('name', { ascending: true });

    if (servicesResult.error) {
      console.error('Erro ao carregar catálogo de serviços:', servicesResult.error);
      panel.innerHTML = '<p class="cf-error-text">Não foi possível carregar os serviços. Feche e abra de novo para tentar outra vez.</p>';
      return false;
    }

    var companyServicesResult = await supabase
      .from('company_services')
      .select('service_id, active')
      .eq('company_id', companyId);

    if (companyServicesResult.error) {
      console.error('Erro ao carregar serviços da empresa:', companyServicesResult.error);
      panel.innerHTML = '<p class="cf-error-text">Não foi possível carregar os serviços contratados. Feche e abra de novo para tentar outra vez.</p>';
      return false;
    }

    var activeMap = {};
    (companyServicesResult.data || []).forEach(function (row) {
      activeMap[row.service_id] = !!row.active;
    });

    var services = servicesResult.data || [];
    panel.innerHTML = '';
    if (services.length === 0) {
      panel.innerHTML = '<p class="cf-loading">Nenhum serviço no catálogo ainda.</p>';
      return true;
    }

    services.forEach(function (service) {
      panel.appendChild(buildServiceToggleRow(company, service, !!activeMap[service.id]));
    });
    // Usuários da empresa (Super Admin, 27/09) — módulo próprio, admin-usuarios.js.
    if (window.CresceForteAdminUsuarios) window.CresceForteAdminUsuarios.montar(companyId, panel);
    return true;
  }

  // Uma linha por serviço: nome, plano daquele serviço (se ele tem plano e a
  // coluna existe) e o liga/desliga. O plano fica ativo mesmo com o serviço
  // desligado: dá para deixar escolhido antes de ligar.
  function buildServiceToggleRow(company, service, isActive) {
    var companyId = company.id;
    var row = document.createElement('div');
    row.className = 'cf-service-row';

    var nameEl = document.createElement('span');
    nameEl.className = 'cf-service-name';
    nameEl.textContent = service.name;
    row.appendChild(nameEl);

    var coluna = colunaDoServico(service.key);
    if (coluna && planoNoBanco(coluna)) {
      row.className += ' cf-service-row-com-plano';
      row.appendChild(buildPlanoRow(company, company.trade_name || company.legal_name || 'empresa sem nome', coluna));
      if (coluna === 'plano_crm' && limitesNoBanco) row.appendChild(buildLimitesRow(company, company.trade_name || company.legal_name || 'empresa sem nome'));
    }

    var msgEl = document.createElement('span');
    msgEl.className = 'cf-service-msg';
    msgEl.setAttribute('role', 'status');
    msgEl.setAttribute('aria-live', 'polite');
    msgEl.hidden = true;

    var toggle = document.createElement('label');
    toggle.className = 'cf-toggle';

    var input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = isActive;
    input.setAttribute('aria-label', 'Ativar ' + service.name);

    var track = document.createElement('span');
    track.className = 'cf-toggle-track';
    var thumb = document.createElement('span');
    thumb.className = 'cf-toggle-thumb';
    track.appendChild(thumb);

    toggle.appendChild(input);
    toggle.appendChild(track);

    input.addEventListener('change', function () {
      var nextActive = input.checked;
      var previousActive = !nextActive;

      input.disabled = true;
      toggle.classList.add('cf-toggle-loading');
      msgEl.hidden = true;

      var payload = {
        company_id: companyId,
        service_id: service.id,
        active: nextActive
      };
      // activated_at records the last time the service was turned ON; leave it
      // untouched when deactivating so the activation history is preserved.
      if (nextActive) {
        payload.activated_at = new Date().toISOString();
      }

      supabase
        .from('company_services')
        .upsert(payload, { onConflict: 'company_id,service_id' })
        .select('service_id')
        .then(function (result) {
          input.disabled = false;
          toggle.classList.remove('cf-toggle-loading');

          // Mesma razão do update de status: sem .select(), RLS bloqueando
          // em silêncio pareceria sucesso (204/error:null, 0 linhas).
          if (result.error || !result.data || !result.data.length) {
            console.error('Erro ao atualizar serviço:', result.error || 'nenhuma linha afetada (RLS?)');
            input.checked = previousActive;
            msgEl.textContent = 'Erro ao salvar. Tente novamente.';
            msgEl.className = 'cf-service-msg cf-service-msg-error';
            msgEl.hidden = false;
            return;
          }

          msgEl.textContent = 'Salvo.';
          msgEl.className = 'cf-service-msg cf-service-msg-ok';
          msgEl.hidden = false;
          setTimeout(function () { msgEl.hidden = true; }, 2500);
        });
    });

    row.appendChild(toggle);
    row.appendChild(msgEl);
    return row;
  }

  // ---------------------------------------------------------------------
  // Nova empresa — a única ação desta tela que NÃO fala direto com o
  // Supabase: criar um usuário no Supabase Auth exige a service_role key,
  // que uma página estática nunca pode guardar. Por isso isto chama a rota
  // nova do backend do CRM (POST /api/plataforma/empresas), passando o
  // access_token da sessão atual — mesmo padrão de apps/web/src/lib/apiV1.js
  // no repo do CRM.
  // ---------------------------------------------------------------------
  var newCompanyToggle = document.getElementById('new-company-toggle');
  var newCompanyForm = document.getElementById('new-company-form');
  var newCompanyCancel = document.getElementById('new-company-cancel');
  var newCompanySubmit = document.getElementById('new-company-submit');
  var newCompanyMsg = document.getElementById('new-company-msg');

  var ncFields = {
    legalName: document.getElementById('nc-legal-name'),
    tradeName: document.getElementById('nc-trade-name'),
    document: document.getElementById('nc-document'),
    email: document.getElementById('nc-email'),
    phone: document.getElementById('nc-phone'),
    adminNome: document.getElementById('nc-admin-nome'),
    adminEmail: document.getElementById('nc-admin-email'),
    assinatura: document.getElementById('nc-assinatura'),
    plano: document.getElementById('nc-plano')
  };
  // Um campo por plano. Toda empresa nova nasce com o CRM ativo (a rota
  // /plataforma/empresas da API liga o serviço 'crm'), então o plano do CRM
  // é pedido sempre, como o do catálogo.
  PLANOS.plano_catalogo.ncCampo = document.getElementById('nc-plano-campo');
  PLANOS.plano_catalogo.ncSelect = ncFields.plano;
  PLANOS.plano_crm.ncCampo = document.getElementById('nc-plano-crm-campo');
  PLANOS.plano_crm.ncSelect = document.getElementById('nc-plano-crm');

  // Sem a coluna no banco (ver PLANOS.noBanco) o campo some e deixa de ser
  // obrigatório: a empresa continua sendo criada como antes, sem aquele plano.
  function atualizaCampoDePlano() {
    COLUNAS_PLANO.forEach(function (coluna) {
      var cfg = PLANOS[coluna];
      if (!cfg.ncCampo || !cfg.ncSelect) return;
      cfg.ncCampo.hidden = !cfg.noBanco;
      cfg.ncSelect.required = cfg.noBanco;
    });
  }

  // O plano não vai no POST da API do CRM (ela não conhece planos): depois que
  // a empresa existe, grava direto, como a troca de plano da lista. Devolve
  // true/false, nunca lança — a empresa já foi criada e a senha temporária
  // tem de aparecer de qualquer jeito.
  //
  // Prazo próprio (8 s): sem ele, um update que trava sem falhar segurava a
  // mensagem com a senha para sempre — e a senha não aparece de novo.
  var GRAVAR_PLANO_PRAZO_MS = 8000;
  // `planos` = { coluna: valor } só com os escolhidos; vão num update só.
  function gravaPlanoDaNovaEmpresa(empresaId, planos) {
    if (!Object.keys(planos).length) return Promise.resolve(true);
    // Plano escolhido e resposta sem o id da empresa (resposta cortada): não
    // dá para gravar, e dizer "salvo" deixaria a empresa sem limite calada.
    if (!empresaId) return Promise.resolve(false);
    var gravacao = supabase
      .from('companies')
      .update(planos)
      .eq('id', empresaId)
      .select('id')
      .then(function (result) {
        if (result.error || !result.data || !result.data.length) {
          console.error('Empresa criada, plano não gravado:', result.error || 'nenhuma linha afetada (RLS?)');
          return false;
        }
        return true;
      }, function (erro) {
        console.error('Empresa criada, plano não gravado:', erro);
        return false;
      });
    var prazo = new Promise(function (ok) {
      setTimeout(function () { ok(false); }, GRAVAR_PLANO_PRAZO_MS);
    });
    return Promise.race([gravacao, prazo]);
  }

  function setNewCompanyFormOpen(open) {
    newCompanyForm.hidden = !open;
    newCompanyToggle.hidden = open;
    if (open) {
      ncFields.legalName.focus();
    } else {
      newCompanyForm.reset();
      newCompanyMsg.hidden = true;
      newCompanyToggle.focus();
    }
  }

  newCompanyToggle.addEventListener('click', function () { setNewCompanyFormOpen(true); });
  newCompanyCancel.addEventListener('click', function () { setNewCompanyFormOpen(false); });

  function showNewCompanyMsg(text, ok, senha) {
    newCompanyMsg.className = 'cf-form-msg ' + (ok ? 'cf-form-msg-ok' : 'cf-form-msg-error');
    newCompanyMsg.innerHTML = '';
    newCompanyMsg.appendChild(document.createTextNode(text));

    if (senha) {
      var wrap = document.createElement('span');
      wrap.className = 'cf-inline-pwd';

      var valueEl = document.createElement('span');
      valueEl.className = 'cf-inline-pwd-value';

      function render(revealed) { valueEl.textContent = revealed ? senha : '••••••••••'; }
      render(false);

      var toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'cf-reveal-btn';
      toggle.setAttribute('aria-label', 'Mostrar senha temporária');
      toggle.setAttribute('aria-pressed', 'false');
      toggle.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + CresceForteAuth.EYE_OPEN + '</svg>';
      CresceForteAuth.wireEyeToggle(toggle, render, { show: 'Mostrar senha temporária', hide: 'Esconder senha temporária' });

      wrap.appendChild(valueEl);
      wrap.appendChild(toggle);
      newCompanyMsg.appendChild(wrap);
    }

    newCompanyMsg.hidden = false;
  }

  newCompanyForm.addEventListener('submit', function (event) {
    event.preventDefault();

    if (!newCompanyForm.checkValidity()) {
      newCompanyForm.reportValidity();
      showNewCompanyMsg('Preencha os campos obrigatórios (marcados com *) antes de criar a empresa.', false);
      return;
    }

    var payload = {
      legalName: ncFields.legalName.value.trim(),
      tradeName: ncFields.tradeName.value.trim() || undefined,
      document: ncFields.document.value.trim() || undefined,
      email: ncFields.email.value.trim() || undefined,
      phone: ncFields.phone.value.trim() || undefined,
      adminNome: ncFields.adminNome.value.trim(),
      adminEmail: ncFields.adminEmail.value.trim(),
      // Só vai quando é "sim": a API liga o padrão certo da "Volta ao funil".
      vendeAssinatura: ncFields.assinatura.value === 'sim' || undefined
    };
    // Remove os campos opcionais vazios em vez de mandar string vazia —
    // a rota trata undefined como "não informado" (zod .optional()).
    Object.keys(payload).forEach(function (key) {
      if (payload[key] === undefined) delete payload[key];
    });
    // Lido AGORA: o form.reset() do sucesso apaga o campo antes da gravação.
    var planoEscolhido = {};
    COLUNAS_PLANO.forEach(function (coluna) {
      var cfg = PLANOS[coluna];
      if (cfg.noBanco && cfg.ncSelect && cfg.ncSelect.value) planoEscolhido[coluna] = cfg.ncSelect.value;
    });

    newCompanySubmit.disabled = true;
    newCompanyCancel.disabled = true;
    newCompanyMsg.hidden = true;
    // Folga de 2 min para relógio do computador adiantado: a conferência
    // procura a empresa com este nome criada a partir daqui.
    var desde = new Date(Date.now() - 120000).toISOString();

    sessaoComPrazo()
      .then(function (token) { return enviarCadastro(payload, token); })
      .then(function (envio) {
        if (envio.semResposta) return conferirSeFoiCriada(payload, desde, planoEscolhido);
        return concluirCadastro(envio.dados, planoEscolhido);
      })
      .catch(function (erro) {
        console.error('Erro ao criar empresa:', erro);
        showNewCompanyMsg(erro.message || 'Não foi possível criar a empresa.', false);
      })
      .finally(function () {
        newCompanySubmit.disabled = false;
        newCompanyCancel.disabled = false;
      });
  });

  var PRAZO_VENCIDO = {};
  function comPrazo(promessa, ms) {
    var id;
    var prazo = new Promise(function (ok) { id = setTimeout(function () { ok(PRAZO_VENCIDO); }, ms); });
    return Promise.race([promessa, prazo]).finally(function () { clearTimeout(id); });
  }

  // Token da sessão, com prazo próprio. Vencido = nada foi enviado ainda.
  function sessaoComPrazo() {
    return comPrazo(supabase.auth.getSession(), SESSAO_PRAZO_MS).then(function (r) {
      if (r === PRAZO_VENCIDO) {
        throw new Error('A sessão do painel não respondeu, e nada foi enviado. Recarregue a página (F5) e tente de novo.');
      }
      var token = r && r.data && r.data.session && r.data.session.access_token;
      if (!token) throw new Error('Sessão expirada. Recarregue a página e faça login novamente.');
      return token;
    });
  }

  // { dados } quando o servidor respondeu 2xx; { semResposta: true } quando o
  // pedido saiu e a resposta não voltou (prazo ou queda de rede: o servidor
  // pode ter criado tudo); Error com a mensagem do servidor quando ele RECUSOU.
  function enviarCadastro(payload, token) {
    var controle = window.AbortController ? new window.AbortController() : null;
    var venceu = false;
    var id = setTimeout(function () { venceu = true; if (controle) controle.abort(); }, CRIAR_EMPRESA_PRAZO_MS);
    var pedido = fetch(PLATFORM_API_BASE + '/plataforma/empresas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body: JSON.stringify(payload),
      signal: controle ? controle.signal : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) {
          throw Object.assign(new Error((body.erro && body.erro.mensagem) || ('Falha ao criar empresa (HTTP ' + res.status + ').')), { respondeu: true });
        }
        return { dados: body.dados };
      });
    }, function () {
      return { semResposta: true };
    });
    // Sem AbortController, o prazo decide sozinho.
    var prazo = new Promise(function (ok) {
      var olhar = setInterval(function () { if (venceu) { clearInterval(olhar); ok({ semResposta: true }); } }, 500);
      pedido.then(function () { clearInterval(olhar); }, function () { clearInterval(olhar); });
    });
    return Promise.race([pedido, prazo]).finally(function () { clearTimeout(id); });
  }

  function concluirCadastro(dados, plano, comoFoi) {
    var empresaId = dados && dados.empresa && dados.empresa.id;
    return gravaPlanoDaNovaEmpresa(empresaId, plano).then(function (planoGravado) {
      var senha = dados && dados.senhaTemporaria;
      var inicio = comoFoi || 'Empresa criada.';
      var texto = planoGravado
        ? (senha ? inicio + ' Senha temporária do administrador — copie agora, ela não aparece de novo:' : inicio)
        : inicio + ' Mas o plano (' + Object.keys(plano).map(function (coluna) { return PLANOS[coluna].nome; }).join(' e ') +
          ') NÃO foi salvo: escolha o plano na lista de empresas abaixo.' +
          (senha ? ' Senha temporária do administrador — copie agora, ela não aparece de novo:' : '');
      showNewCompanyMsg(texto, planoGravado, senha);
      // Limpa os campos (não a mensagem): clicar "Criar empresa" de novo por
      // engano não reenvia os mesmos dados.
      newCompanyForm.reset();
      loadCompanies();
    });
  }

  function esperar(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }

  function chamarPlataforma(metodo, rota, token) {
    var controle = window.AbortController ? new window.AbortController() : null;
    var id = setTimeout(function () { if (controle) controle.abort(); }, USUARIOS_PRAZO_MS);
    return fetch(PLATFORM_API_BASE + rota, {
      method: metodo,
      headers: { 'Authorization': 'Bearer ' + token },
      signal: controle ? controle.signal : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) { return { ok: res.ok, corpo: body }; });
    }).finally(function () { clearTimeout(id); });
  }

  // A resposta se perdeu: a empresa com este nome, criada agora, existe? E o
  // administrador dela? Se sim, gera a senha (a da resposta perdida não volta:
  // o Auth guarda só o hash) e termina o cadastro como se nada tivesse havido.
  function conferirSeFoiCriada(payload, desde, plano) {
    showNewCompanyMsg('A resposta do servidor não chegou. Conferindo se a empresa foi criada…', true);
    var email = String(payload.adminEmail || '').trim().toLowerCase();
    var tentativa = 0;
    var empresaAchada = null;

    function rodada() {
      tentativa++;
      return supabase
        .from('companies')
        .select('id')
        .eq('legal_name', payload.legalName)
        .gte('created_at', desde)
        .order('created_at', { ascending: false })
        .limit(1)
        .then(function (r) {
          if (r.error) throw new Error(MSG_SEM_CONFIRMACAO);
          var empresa = r.data && r.data[0];
          if (!empresa) return null;
          empresaAchada = empresa.id;
          return sessaoComPrazo().then(function (token) {
            var base = '/plataforma/empresas/' + encodeURIComponent(empresa.id) + '/usuarios';
            return chamarPlataforma('GET', base, token).then(function (lista) {
              var usuarios = (lista.ok && Array.isArray(lista.corpo.dados)) ? lista.corpo.dados : [];
              var admin = usuarios.filter(function (u) { return String(u.email || '').toLowerCase() === email; })[0];
              // Empresa ainda sem o administrador: o servidor pode estar no meio.
              if (!admin) return null;
              return chamarPlataforma('POST', base + '/' + encodeURIComponent(admin.id) + '/senha', token).then(function (r2) {
                var senha = r2.ok && r2.corpo.dados ? r2.corpo.dados.senhaTemporaria : null;
                return { empresa: { id: empresa.id }, senhaTemporaria: senha, senhaFalhou: !senha };
              }, function () {
                return { empresa: { id: empresa.id }, senhaTemporaria: null, senhaFalhou: true };
              });
            });
          });
        })
        .then(function (achado) {
          if (achado) return achado;
          if (tentativa >= CONFERIR_TENTATIVAS) return null;
          return esperar(CONFERIR_INTERVALO_MS).then(rodada);
        });
    }

    return rodada().then(function (achado) {
      if (!achado) {
        if (empresaAchada) {
          throw new Error('A empresa foi criada, mas o administrador ainda não apareceu. Recarregue a página em um minuto e confira na lista; não crie de novo.');
        }
        throw new Error('A empresa NÃO foi criada: o servidor não chegou a gravar. Pode tentar de novo.');
      }
      if (achado.senhaFalhou) {
        return concluirCadastro({ empresa: achado.empresa }, plano,
          'Empresa criada (a resposta do servidor não chegou), mas não consegui gerar a senha agora: na lista, abra os usuários da empresa e use "Nova senha".');
      }
      return concluirCadastro(achado, plano, 'Empresa criada (a resposta do servidor não chegou; esta é uma senha nova).');
    }, function (erro) {
      throw new Error(erro && erro.message ? erro.message : MSG_SEM_CONFIRMACAO);
    });
  }
})();
