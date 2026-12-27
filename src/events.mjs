// Recent events (short-memory.mjs) together with the pictures and recordings they were learned from.
import { createShortMemoryStore } from './short-memory.mjs';

export function createEvents(db, { timeZone, clock }) {
  const store = createShortMemoryStore(db, { timeZone });
  const fromMedia = db.prepare('SELECT 1 FROM attachment_event_source s JOIN short_events e ON e.id=s.event_id WHERE e.source_message_id=? AND e.topic=? LIMIT 1');
  const ofMessage = db.prepare('SELECT id, evidence FROM short_events WHERE source_message_id=?');
  const addMedia = db.prepare('INSERT OR IGNORE INTO attachment_event_source(event_id,attachment_id) VALUES(?,?)');
  return {
    // The last days. What came from a picture or a recording is marked: those are not his words.
    context: () => store.context(clock.iso()).map(event => fromMedia.get(event.source_message_id, event.topic)
      ? { ...event, source: 'attachment', evidence: `[附件的描述] ${event.evidence}` } : event),
    topics: () => store.topics(),
    // found: [{ …event, media: [attachment rows] }]
    save(source, found) {
      const mediaEvidence = found.filter(event => event.media.length).map(event => String(event.evidence ?? ''));
      store.ingest({ ...source, content: [source.content, ...mediaEvidence].join('\n') },
        { events: found.map(event => ({ ...event, repeatable: !event.media.length && event.occurrence === 'new' })) });
      for (const row of ofMessage.all(source.id)) for (const media of found.find(event => event.evidence === row.evidence)?.media ?? []) addMedia.run(row.id, media.id);
    },
    habits: at => store.promotions(at)
  };
}
