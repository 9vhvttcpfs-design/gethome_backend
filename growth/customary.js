// Listings that must not be shown, mailed or marketed yet: customary properties that are not approved.
// Safe before the migration has run (the column does not exist -> nothing is hidden).
async function hiddenCustomaryIds(db) {
  try {
    const { data, error } = await db.from('properties').select('id').eq('ownership_type', 'customary').neq('customary_status', 'approved').limit(1000);
    if (error) return [];
    return (data || []).map((r) => r.id);
  } catch (e) { return []; }
}
function withoutHidden(q, ids) {
  return ids && ids.length ? q.not('id', 'in', '(' + ids.join(',') + ')') : q;
}
module.exports = { hiddenCustomaryIds, withoutHidden };
