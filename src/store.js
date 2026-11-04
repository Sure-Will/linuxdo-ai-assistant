const copyRecord = value => JSON.parse(JSON.stringify(value));

// 一问一答同键保存，保证两个标签页同时生成时不会把消息交错成错误的问答配对。
function recordTurns(session) {
  const turns = [];
  for (let i = 0; i < session.messages.length; i++) {
    const first = session.messages[i], messages = [first];
    if (first.role === 'user' && session.messages[i + 1]?.role === 'assistant') messages.push(session.messages[++i]);
    turns.push({ sessionId: session.id, messages, order: first.createdAt ?? session.createdAt ?? 0, position: turns.length });
  }
  return turns;
}

export class TopicStore {
  constructor({ get, set, keys }) { this.get = get; this.set = set; this.keys = keys; this.saved = new WeakMap(); }

  read(topicId) {
    // v1 整记录只读保留；新会话、问答和显式设置分别写 v2，不需要有竞争窗口的迁移或共享索引。
    const legacy = this.get(`linuxdo-ai:v1:topic:${topicId}`, null);
    const prefix = `linuxdo-ai:v2:topic:${topicId}:`;
    const sessions = new Map(), turns = new Map();
    const acceptTurn = turn => turns.set(`${turn.sessionId}:${turn.messages[0].id}`, turn);
    for (const session of Array.isArray(legacy?.sessions) ? legacy.sessions : []) {
      if (!session?.id || !Array.isArray(session.messages)) continue;
      const saved = copyRecord(session);
      sessions.set(saved.id, saved);
      recordTurns(saved).forEach(acceptTurn);
    }
    for (const key of this.keys()) {
      if (key.startsWith(`${prefix}session:`)) {
        const session = this.get(key, null);
        if (session?.id) sessions.set(session.id, { ...session, messages: [] });
      } else if (key.startsWith(`${prefix}turn:`)) {
        const turn = this.get(key, null);
        if (turn?.sessionId && turn.messages?.length) acceptTurn(turn);
      }
    }
    const replaced = new Set();
    for (const turn of turns.values()) {
      const prior = turn.messages[0].replaces;
      if (prior) replaced.add(`${turn.sessionId}:${prior}`);
    }
    const ordered = [...turns.entries()].filter(([id]) => !replaced.has(id)).map(([, turn]) => turn)
      .sort((a, b) => a.order - b.order || a.position - b.position || a.messages[0].id.localeCompare(b.messages[0].id));
    for (const session of sessions.values()) session.messages = [];
    for (const turn of ordered) sessions.get(turn.sessionId)?.messages.push(...turn.messages);
    return {
      version: 2, title: this.get(`${prefix}title`, legacy?.title || ''), activeId: this.get(`${prefix}activeId`, legacy?.activeId),
      sessions: [...sessions.values()].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)),
    };
  }

  remember(record) { this.saved.set(record, copyRecord(record)); }

  write(topicId, record) {
    const prefix = `linuxdo-ai:v2:topic:${topicId}:`, previous = this.saved.get(record);
    const before = new Map((previous?.sessions || []).map(session => [session.id, session]));
    for (const session of record.sessions) {
      const old = before.get(session.id);
      // 空会话会在加载时沿用全局默认；第一问开始后需要把实际使用的范围固化下来。
      if (!old || old.scope !== session.scope || (!old.messages.length && session.messages.length)) {
        this.set(`${prefix}session:${session.id}`, { id: session.id, createdAt: session.createdAt, scope: session.scope });
      }
      const oldTurns = new Map(old ? recordTurns(old).map(turn => [turn.messages[0].id, turn]) : []);
      for (const turn of recordTurns(session)) {
        // 只写本页新增或改变的问答。旧快照里的其他消息永远不会回写覆盖另一个生成任务。
        if (JSON.stringify(turn.messages) !== JSON.stringify(oldTurns.get(turn.messages[0].id)?.messages)) {
          this.set(`${prefix}turn:${turn.messages[0].id}`, turn);
        }
      }
    }
    for (const field of ['title', 'activeId']) if (record[field] !== previous?.[field]) this.set(`${prefix}${field}`, record[field]);
    this.remember(record);
  }
}
