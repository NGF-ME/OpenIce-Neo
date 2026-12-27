// One thing at a time: replies, messages she writes first and manual window changes all pass through here.
const LIMIT = 8;

export function createTurnQueue() {
  let tail = Promise.resolve(), pending = 0;
  function run(job) {
    if (pending >= LIMIT) return Promise.reject(Object.assign(new Error('消息有点挤，我先把前面的话说完。'), { status: 429 }));
    pending++;
    const task = tail.then(job);
    tail = task.catch(() => {}).finally(() => { pending--; });
    return task;
  }
  run.busy = () => pending > 0;
  return run;
}
