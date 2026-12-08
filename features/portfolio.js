// Loads one landlord's portfolio (properties, tenants, payments, expenses)
// for the features that summarize it: the assistant, owner statements, the
// accounting export and the read-only API.
async function loadPortfolio(supabase, userId, { from = null, to = null, propertyIds = null } = {}) {
  let pq = supabase.from('properties').select('id, address, city, province, postal_code, property_type, bedrooms, owner_id').eq('user_id', userId);
  if (propertyIds) pq = pq.in('id', propertyIds.length ? propertyIds : ['00000000-0000-0000-0000-000000000000']);
  let { data: properties, error } = await pq;
  if (error && /owner_id/.test(error.message || '')) {
    // Owner portal columns not added yet: load without them.
    let q2 = supabase.from('properties').select('id, address, city, province, postal_code, property_type, bedrooms').eq('user_id', userId);
    if (propertyIds) q2 = q2.in('id', propertyIds.length ? propertyIds : ['00000000-0000-0000-0000-000000000000']);
    ({ data: properties } = await q2);
  }
  properties = properties || [];
  const ids = properties.map((p) => p.id);
  if (!ids.length) return { properties, tenants: [], payments: [], expenses: [] };

  const { data: tenants } = await supabase.from('tenants')
    .select('id, property_id, name, email, phone, unit_label, rent_amount, rent_due_day, lease_start_date, lease_end_date, preferred_language, payment_method_pref, renewal_response, renewal_new_rent, renewal_effective_date, renewal_notice_sent_at')
    .in('property_id', ids);
  const tIds = (tenants || []).map((t) => t.id);

  let payQ = tIds.length
    ? supabase.from('payments').select('id, tenant_id, amount, payment_date, payment_method, status, created_at').in('tenant_id', tIds)
    : null;
  let expQ = supabase.from('expenses').select('id, property_id, category, amount, expense_date, notes').in('property_id', ids);
  if (from) { if (payQ) payQ = payQ.gte('payment_date', from); expQ = expQ.gte('expense_date', from); }
  if (to) { if (payQ) payQ = payQ.lte('payment_date', to); expQ = expQ.lte('expense_date', to); }
  const [payRes, expRes] = await Promise.all([payQ || Promise.resolve({ data: [] }), expQ]);
  return { properties, tenants: tenants || [], payments: payRes.data || [], expenses: expRes.data || [] };
}

module.exports = { loadPortfolio };
