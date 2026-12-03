/**
 * O disco e a verdade; isto aqui e um indice descartavel sobre ele.
 *
 * Todo evento vai para um JSONL append-only e so depois atualiza a memoria.
 * Apagar o indice e reiniciar o daemon reconstroi tudo -- e por isso que nao
 * existe banco: seria uma segunda fonte para dessincronizar.
 */
import { appendFileSync, closeSync, mkdirSync, openSync, readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { join } from 'node:path'

import { sessaoProtegida } from './estadoPublico.js'

export class Estado {
  #janela

  #ttlMs

  #maxIdadeSessaoMs

  #chunk

  constructor(dir, { janela = 200, ttlMs = 15 * 60000, maxIdadeSessaoMs = 24 * 3600_000, leituraChunkBytes = 1 << 20 } = {}) {
    mkdirSync(dir, { recursive: true })
    this.arquivo = join(dir, 'events.jsonl')
    this.#janela = janela
    this.#ttlMs = ttlMs
    this.#maxIdadeSessaoMs = maxIdadeSessaoMs
    this.#chunk = leituraChunkBytes
    this.sessoes = new Map()
    this.fluxo = []
    this.grafo = []
    this.contadores = { eventos: 0, falhas: 0 }
    this.#remontar()
    // Sem isto, todo boot reconstrói do JSONL inteiro e o índice em memória
    // cresce sem fim (era assim que `estado-publico/sessoes.json` chegou a
    // carregar 160 sessões -- todo o histórico dos hooks, nunca só quem
    // ainda trabalha). O JSONL em si nunca é podado: é o disco que é a
    // verdade; isto aqui é só o índice descartável sobre ele.
    this.podar()
  }

  /**
   * Poda periódica (CARD-120c): tira do índice em memória a sessão sem
   * NENHUM evento há mais de `maxIdadeSessaoMs` (padrão 24h). Não mexe no
   * `events.jsonl` -- só no `Map` que `snapshot()`/`publicar()` leem --
   * então uma sessão podada que voltar a mandar evento reaparece normalmente.
   * `deusSessionId`/`cardsEmDoing` (revisão do PR #7) marcam quem a idade
   * sozinha não pode apagar -- ver `sessaoProtegida` em `estadoPublico.js`.
   */
  podar({ agora = Date.now(), maxIdadeMs = this.#maxIdadeSessaoMs, deusSessionId = null, cardsEmDoing = null } = {}) {
    for (const [id, s] of this.sessoes) {
      if (sessaoProtegida(s, { deusSessionId, cardsEmDoing })) continue
      const idadeMs = s.ultimo ? agora - Date.parse(s.ultimo) : Infinity
      if (idadeMs > maxIdadeMs) this.sessoes.delete(id)
    }
  }

  registrar(evento) {
    appendFileSync(this.arquivo, JSON.stringify(evento) + '\n')
    this.#aplicar(evento)
    return evento
  }

  /** Todos os eventos do disco -- as metricas olham a historia, nao a janela. */
  todos() {
    const saida = []
    for (const linha of this.#linhas()) {
      try {
        saida.push(JSON.parse(linha))
      } catch {
        // linha ruim (ex.: truncada com o disco cheio) nao cega as metricas
      }
    }
    return saida
  }

  /**
   * Linhas nao vazias do JSONL, lidas em pedacos (CARD-1328): o arquivo chega
   * a centenas de MB e `readFileSync(...).split('\n')` estourava o heap do
   * daemon (crash-loop SIGABRT sob MemoryMax=512M). Aqui o pico e o chunk
   * mais a maior linha, nao o arquivo inteiro.
   */
  *#linhas() {
    let fd
    try {
      fd = openSync(this.arquivo, 'r')
    } catch {
      return // primeiro boot: nao ha o que ler
    }
    try {
      const buf = Buffer.allocUnsafe(this.#chunk)
      const decoder = new StringDecoder('utf8')
      let resto = ''
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null)
        if (n === 0) break
        const partes = (resto + decoder.write(buf.subarray(0, n))).split('\n')
        resto = partes.pop()
        for (const l of partes) if (l.trim()) yield l
      }
      resto += decoder.end()
      if (resto.trim()) yield resto
    } finally {
      closeSync(fd)
    }
  }

  snapshot() {
    const agora = Date.now()
    return {
      // Sessao viva e a que deu sinal ha pouco. Quase nenhuma manda
      // `SessionEnd`, entao esperar por ele enche o painel de fantasmas e
      // esconde quem esta trabalhando de verdade.
      sessoes: [...this.sessoes.values()]
        .map((s) => ({
          ...s,
          ativa: s.ativa && agora - Date.parse(s.ultimo) < this.#ttlMs,
          inativoMs: agora - Date.parse(s.ultimo),
        }))
        .sort((a, b) => b.ultimo.localeCompare(a.ultimo)),
      fluxo: this.fluxo,
      grafo: this.grafo,
      contadores: this.contadores,
    }
  }

  #aplicar(e) {
    this.contadores.eventos++
    if (e.payload?.ok === false) this.contadores.falhas++

    this.fluxo.push(e)
    if (this.fluxo.length > this.#janela) this.fluxo.shift()

    // O start nem sempre chega; o stop chega. Contar pelo que existe.
    if ((e.kind === 'subagent.start' || e.kind === 'subagent.stop') && e.parent_agent) {
      const igual = (x) => x.de === e.parent_agent && x.para === (e.agent ?? e.session)
      if (!this.grafo.some(igual)) {
        this.grafo.push({
          de: e.parent_agent,
          para: e.agent ?? e.session,
          agente: e.agent,
          // Quando o harness não diz quem é o subagente, isto fica explícito
          // na tela em vez de virar um nó com nome de uuid sem explicação.
          anonimo: !e.agent,
        })
      }
    }

    // Evento de sistema (decisao de gate, movimentacao de card) nao tem sessao,
    // e nao pode virar um agente fantasma no painel.
    if (!e.session) return

    const s = this.sessoes.get(e.session) ?? {
      id: e.session, agente: e.agent, projeto: null, card: null, ultimoPasso: null,
      ativa: true, eventos: 0, inicio: e.ts, ultimo: e.ts,
    }
    // UUID nao diz nada; o nome do projeto diz tudo.
    const cwd = e.payload?.cwd
    if (cwd) s.projeto = String(cwd).split(/[/\\]/).filter(Boolean).pop() ?? null
    s.eventos++
    s.ultimo = e.ts
    if (e.agent) s.agente = e.agent
    // Sticky: uma sessao fica no mesmo card entre eventos que nao o carregam
    // (ex.: um tool.post fora do card, no meio de uma tarefa dentro dele).
    if (e.card) s.card = e.card
    // So o tipo do evento -- nunca o comando/arquivo, que pode ter segredo e
    // e o que CARD-120 publica pra fora da maquina.
    s.ultimoPasso = e.kind
    if (e.kind === 'session.end') s.ativa = false
    if (e.kind === 'session.start') s.ativa = true
    this.sessoes.set(e.session, s)
  }

  #remontar() {
    for (const linha of this.#linhas()) {
      try {
        this.#aplicar(JSON.parse(linha))
      } catch {
        // Uma linha ruim nao pode cegar o daemon inteiro.
      }
    }
  }
}
