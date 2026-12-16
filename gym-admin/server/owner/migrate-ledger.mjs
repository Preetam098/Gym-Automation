import { MongoClient, ObjectId } from 'mongodb';
import { migrationService } from './migration.js';

const [action, target, steps] = process.argv.slice(2);
const dbName = process.env.MONGODB_DB || '';
const uri = process.env.MONGODB_URI || '';
if (!/^gym_owner_staging_scale(?:_[a-z0-9_]+)?$/.test(dbName) ||
    !/^mongodb:\/\/(?:127\.0\.0\.1|localhost|mongo)(?::[0-9]{1,5})?(?:\/\?[^\r\n]*)?$/.test(uri)) {
  throw Error('Use an isolated gym_owner_staging_scale database on local MongoDB or the dedicated staging Docker service.');
}
if (!['analyze', 'dry-run', 'migrate', 'resume', 'status', 'reconcile', 'rollback'].includes(action) ||
    !(ObjectId.isValid(target) && /^[0-9a-f]{24}$/i.test(target) || target === '--all' && action !== 'rollback') ||
    steps !== undefined && !/^[1-9][0-9]*$/.test(steps)) {
  throw Error('Usage: migrate-ledger.mjs analyze|dry-run|migrate|resume|status|reconcile|rollback GYM_ID|--all [MAX_BATCHES]');
}
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
try {
  await client.connect();
  const db = client.db(dbName);
  const service = migrationService({ client, db });
  const run = async id => {
    if (action === 'status') return (await service.status(id)) ?? { gymId: id, state: 'Not started' };
    if (action === 'analyze') return service.analyze(id);
    if (action === 'reconcile') return service.verify(id);
    if (action === 'rollback') return service.rollback(id);
    if (action === 'resume' && !(await service.status(id))) throw Error('Start this gym migration before resuming.');
    return service.migrate(id, { dryRun: action === 'dry-run', stepLimit: steps === undefined ? undefined : Number(steps) });
  };
  if (target === '--all') {
    for await (const { _id } of service.batch()) {
      try { console.log(JSON.stringify(await run(_id))); }
      catch (error) { console.error(JSON.stringify({ gymId: _id, error: error.message })); process.exitCode = 1; }
    }
  } else console.log(JSON.stringify(await run(new ObjectId(target))));
} finally { await client.close(); }
