export function planGymUpdates($, $input, headers) {
  const config = $('Gym Settings').first().json;
  const inputs = $input.first().json.valueRanges;
  const policy = config.registrationPolicy;

  const DAY = 86400000;
  const now = new Date();
  const local = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(part => [part.type, part.value]));
  const today = local.year + '-' + local.month + '-' + local.day;
  const hour = Number(local.hour);
  const stamp = now.toISOString();

  const iso = value => new Date(value).toISOString().slice(0, 10);
  const dayAfter = (date, days) => iso(Date.parse(date) + days * DAY);
  const clean = value => String(value ?? '').trim();
  const truthy = value => flag(value) === true;
  function flag(value) {
    if (value === true || ['true', 'yes'].includes(clean(value).toLowerCase())) return true;
    if (value === false || ['false', 'no'].includes(clean(value).toLowerCase())) return false;
    return undefined;
  }

  if (policy && (typeof policy.requireFullPayment !== 'boolean' || typeof policy.expireUnpaid !== 'boolean' ||
      typeof config.dryRun !== 'boolean' || config.timezone !== 'Asia/Kolkata')) {
    throw new Error('Phase 1 requires boolean membership policy and dry run settings, and the Asia/Kolkata timezone.');
  }

  function sheetDate(value) {
    const valueAsDate = typeof value === 'number' && value >= 36526 && value < 73051
      ? iso(Date.UTC(1899, 11, 30) + Math.floor(value) * DAY)
      : clean(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(valueAsDate) ||
        !Number.isFinite(Date.parse(valueAsDate)) ||
        iso(Date.parse(valueAsDate)) !== valueAsDate ||
        valueAsDate < '2000-01-01' || valueAsDate > '2099-12-31') return '';
    return valueAsDate;
  }

  function addMonths(date, months) {
    const [year, month, day] = date.split('-').map(Number);
    const last = new Date(Date.UTC(year, month - 1 + months + 1, 0)).getUTCDate();
    return iso(Date.UTC(year, month - 1 + months, Math.min(day, last)));
  }

  function cents(value) {
    const raw = clean(value);
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) return NaN;
    const amount = Math.round(Number(raw) * 100);
    return Number.isSafeInteger(amount) ? amount : NaN;
  }

  function phoneDigits(value) {
    const digits = clean(value).replace(/[ +()-]/g, '');
    if (/^[6-9]\d{9}$/.test(digits)) return '91' + digits;
    return /^[1-9]\d{7,14}$/.test(digits) ? digits : '';
  }

  function indianMobile(value) {
    const raw = clean(value).replace(/[ ()-]/g, '');
    const match = /^(?:\+91|0091|91|0)?([6-9]\d{9})$/.exec(raw);
    return match ? '91' + match[1] : '';
  }

  function membershipStatus(member) {
    if (member.expiry < today && (policy.expireUnpaid || !member.balance || !policy.requireFullPayment)) return 'Expired';
    if (policy.requireFullPayment && member.balance) return 'Pending';
    return member.membershipStart > today ? 'Scheduled' : 'Active';
  }

  function paymentStatus(member) {
    if (!member.balance) return 'Paid';
    return member.balance < member.fee ? 'Partially Paid' : 'Unpaid';
  }

  const data = {};
  Object.keys(headers).forEach((tab, index) => {
    const rows = inputs?.[index]?.values ?? [];
    const actual = rows[0] ?? [];
    const matches = headers[tab].every((name, col) => actual[col] === name ||
      (name === 'Timestamp' && actual[col] === 'टाइमस्टैम्प'));
    if (!matches) {
      throw new Error('Header mismatch in ' + tab + '. Use the exact headers from the setup guide.');
    }
    data[tab] = rows;
  });

  const writes = [];
  const notices = [];
  const problems = [];
  const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
  const currency = value => inr.format(value / 100);
  const range = (tab, first, last, row) => tab + '!' + first + row + ':' + last + row;
  const write = (range, values) => writes.push({ range, values: [values] });
  const items = rows => rows.slice(1).map((cells, index) => ({ cells, row: index + 2 }))
    .filter(({ cells }) => cells.some(value => value !== '' && value !== null && value !== undefined && value !== false));

  const planKey = name => {
    const key = clean(name).toLowerCase();
    return policy ? key.replace(/[-\s]+/g, ' ') : key;
  };
  const standardMonths = { monthly: 1, quarterly: 3, 'half yearly': 6, yearly: 12 };
  const inactivePlans = new Set();
  const validMonths = months => Number.isInteger(months) && months >= 1 && months <= 60;
  const plans = new Map();
  const seenPlans = new Set();
  const invalidPlans = new Set();

  for (const { cells, row } of items(data.Plans)) {
    const [rawName, rawMonths, rawFee, active] = cells;
    const name = clean(rawName);
    const key = planKey(name);
    const months = Number(rawMonths);
    const fee = cents(rawFee);
    const isActive = truthy(active);
    if (seenPlans.has(key)) {
      plans.delete(key);
      invalidPlans.add(key);
      problems.push('Plans row ' + row + ': duplicate plan name.');
      continue;
    }
    if (key) seenPlans.add(key);
    if (policy) {
      const issues = [];
      if (!key) issues.push('enter a plan name');
      if (!validMonths(months)) issues.push('duration must be a whole number from 1 to 60');
      else if (Object.hasOwn(standardMonths, key) && months !== standardMonths[key]) {
        issues.push('duration must be ' + standardMonths[key] + ' months for this standard plan');
      }
      if (!(fee > 0)) issues.push('fee must be a positive INR amount with at most two decimals');
      if (flag(active) === undefined) issues.push('Active must be Yes/No or a checkbox');
      if (issues.length) {
        problems.push('Plans row ' + row + ': ' + issues.join(', ') + '.');
        continue;
      }
      if (!isActive) inactivePlans.add(key);
    }
    if (!key || !validMonths(months) || !(fee > 0)) {
      if (key) invalidPlans.add(key);
      problems.push('Plans row ' + row + ': enter a plan name, duration of 1 to 60 months, and a positive fee.');
      continue;
    }
    if (isActive) plans.set(key, { name, months, fee });
  }

  if (policy) {
    if (problems.length) throw new Error('Invalid Plans catalogue. ' + problems.join(' '));
    if (!plans.size) throw new Error(items(data.Plans).length
      ? 'Plans catalogue has no active plans. Set Active to Yes for an approved plan.'
      : 'Plans catalogue is empty. Add owner-approved plans to Plans!A2:D before processing signups.');
  }

  function renewalTerms(member, requestedPlan = '') {
    const current = { name: member.plan, fee: member.fee, months: member.months };
    if (member.credit) return member.renewal ?? current;
    const nextPlan = requestedPlan || member.nextPlan;
    if (nextPlan) return plans.get(planKey(nextPlan));
    if (invalidPlans.has(planKey(member.plan))) return undefined;
    return plans.get(planKey(member.plan)) ?? current;
  }

  const members = new Map();
  const signupKeys = new Map();
  const membersByPhone = new Map();
  const membersByEmail = new Map();
  const changed = new Set();
  let nextMemberRow = data.Members.length + 1;

  for (const { cells, row } of items(data.Members)) {
    const [
      id, name, mobile, plan, start, expiry, optedIn, balance, credit, fee, months, signupKey,
      lastPayment, nextPlan, renewalPlan, renewalFee, renewalMonths, ,
      email, storedStatus, storedPaymentStatus, membershipStart,
    ] = cells;
    const hasRenewalTerms = [renewalPlan, renewalFee, renewalMonths].some(value => clean(value));
    const renewal = hasRenewalTerms
      ? { name: clean(renewalPlan), fee: cents(renewalFee), months: Number(renewalMonths) }
      : null;
    const member = {
      id: clean(id).toUpperCase(), name: clean(name), phone: phoneDigits(mobile),
      plan: clean(plan), start: sheetDate(start), expiry: sheetDate(expiry),
      optedIn: truthy(optedIn), balance: cents(balance), credit: cents(credit),
      fee: cents(fee), months: Number(months), signupKey: clean(signupKey),
      lastPayment: sheetDate(lastPayment), nextPlan: clean(nextPlan), renewal, row,
      membershipStart: clean(membershipStart) ? sheetDate(membershipStart) : sheetDate(start),
      storedStatus, storedPaymentStatus,
    };
    if (!member.id || members.has(member.id) || !member.name || !member.start ||
        !member.expiry || member.expiry < member.start || !Number.isFinite(member.balance) ||
        !Number.isFinite(member.credit) || !(member.fee > 0) || !validMonths(member.months) ||
        member.credit >= (renewal?.fee ?? member.fee) ||
        (renewal && (!member.credit || !renewal.name || !(renewal.fee > 0) || !validMonths(renewal.months))) ||
        (clean(lastPayment) && !member.lastPayment) ||
        (policy && (member.balance > member.fee || !member.membershipStart ||
          member.membershipStart < member.start || member.membershipStart > member.expiry)) ||
        (member.signupKey && signupKeys.has(member.signupKey))) {
      throw new Error('Fix invalid or duplicate member data on Members row ' + row);
    }
    members.set(member.id, member);
    if (member.signupKey) signupKeys.set(member.signupKey, member.id);
    if (policy) {
      const identityPhone = indianMobile(mobile);
      const identityEmail = clean(email).toLowerCase();
      if (identityPhone) membersByPhone.set(identityPhone, membersByPhone.has(identityPhone) ? '' : member.id);
      if (identityEmail) membersByEmail.set(identityEmail, membersByEmail.has(identityEmail) ? '' : member.id);
    }
  }

  let nextMemberSequence = 2n;
  for (const id of members.keys()) {
    const match = /^GYM-F(\d+)$/.exec(id);
    if (!match) continue;
    const sequence = BigInt(match[1]);
    if (sequence >= nextMemberSequence) nextMemberSequence = sequence + 1n;
  }

  let added = 0;
  let duplicateSignups = 0;
  let returningSignups = 0;
  let rejectedSignups = 0;
  let previouslyFlaggedSignups = 0;
  function finishSignup(row, status, reason = '', memberId = '') {
    write(range('Signups', 'H', 'K', row), [status, reason, stamp, memberId]);
    if (reason) problems.push('Signups row ' + row + ': ' + reason);
  }

  for (const { cells, row } of items(data.Signups)) {
    const [timestamp, name, mobile, planName, startDate, optedIn, rawEmail, recordedStatus] = cells;
    const phone = policy ? indianMobile(mobile) : phoneDigits(mobile);
    const start = sheetDate(startDate);
    const key = planKey(planName);
    const plan = plans.get(key);
    const signupKey = clean(timestamp) + '|' + phone;
    const fullName = clean(name);
    const email = clean(rawEmail).toLowerCase();
    if (policy) {
      if (recordedStatus && recordedStatus !== 'RETRY') {
        if (!['PROCESSED', 'DUPLICATE', 'REVIEW_EXISTING', 'ERROR'].includes(recordedStatus)) {
          throw new Error('Invalid Processing Status in Signups row ' + row + '.');
        }
        if (recordedStatus === 'REVIEW_EXISTING' || recordedStatus === 'ERROR') previouslyFlaggedSignups++;
        continue;
      }
      if (timestamp && phone && signupKeys.has(signupKey)) {
        duplicateSignups++;
        finishSignup(row, 'DUPLICATE', 'This response was already processed.', signupKeys.get(signupKey));
        continue;
      }

      const phoneMatch = membersByPhone.get(phone);
      const emailMatch = email ? membersByEmail.get(email) : undefined;
      if (phoneMatch !== undefined || emailMatch !== undefined) {
        returningSignups++;
        const memberId = phoneMatch === '' || emailMatch === '' || (phoneMatch && emailMatch && phoneMatch !== emailMatch)
          ? '' : phoneMatch || emailMatch;
        finishSignup(row, 'REVIEW_EXISTING', 'Existing contact. Staff must confirm identity and any renewal.', memberId);
        continue;
      }

      let reason = '';
      if (!(typeof timestamp === 'number' && sheetDate(timestamp)) &&
          !(typeof timestamp === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp) &&
            sheetDate(timestamp.slice(0, 10)) && Number.isFinite(Date.parse(timestamp)))) {
        reason = 'Missing or invalid response timestamp. Use the original Forms serial or ISO timestamp with timezone.';
      } else if (!fullName || fullName.length > 120 || !/\p{L}/u.test(fullName) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(fullName)) {
        reason = 'Enter a customer name containing letters, up to 120 characters.';
      } else if (!phone) {
        reason = 'Enter a valid Indian mobile number.';
      } else if (email && (email.length > 254 || !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(email) ||
        email.startsWith('.') || email.includes('..') || email.includes('.@') || email.indexOf('@') > 64)) {
        reason = 'Enter a valid email address or leave it blank.';
      } else if (!plan) {
        reason = inactivePlans.has(key) ? 'Selected plan is inactive.' : 'Select a plan from the active Plans catalogue.';
      } else if (!start || !sheetDate(addMonths(start, plan.months))) {
        reason = 'Enter a valid joining date and supported expiry.';
      } else if (flag(optedIn) === undefined) {
        reason = 'Record WhatsApp consent as Yes or No.';
      }
      if (reason) {
        rejectedSignups++;
        finishSignup(row, 'ERROR', reason);
        continue;
      }
    } else {
      if (signupKeys.has(signupKey)) continue;
      if (!timestamp || !fullName || !phone || !start || !plan) {
        problems.push('Signups row ' + row + ': invalid name, phone, plan or date.');
        continue;
      }
    }
    const id = 'GYM-F' + String(nextMemberSequence).padStart(5, '0');
    nextMemberSequence++;
    const member = {
      id, name: fullName, phone, plan: plan.name, start, membershipStart: start,
      expiry: addMonths(start, plan.months), optedIn: truthy(optedIn),
      balance: plan.fee, credit: 0, fee: plan.fee,
      months: plan.months, signupKey, lastPayment: '', nextPlan: '', renewal: null, row: nextMemberRow++,
      isNew: true, timestamp, email,
    };
    members.set(id, member);
    signupKeys.set(signupKey, id);
    if (policy) {
      membersByPhone.set(phone, id);
      if (email) membersByEmail.set(email, id);
      finishSignup(row, 'PROCESSED', '', id);
    }
    changed.add(member);
    added++;
  }

  const payments = items(data.Payments);
  const references = new Set();
  const collections = { CASH: 0, UPI: 0 };
  const yesterday = dayAfter(today, -1);
  let processed = 0;
  for (const { cells, row } of payments) {
    const [, amount, rawMethod, rawReference, date, , status] = cells;
    if (status !== 'PROCESSED') continue;
    const method = clean(rawMethod).toUpperCase();
    const reference = method + ':' + clean(rawReference).toUpperCase();
    if (!Object.hasOwn(collections, method) || !clean(rawReference) ||
        !(cents(amount) > 0) || !sheetDate(date) || references.has(reference)) {
      throw new Error('Fix the processed payment data on Payments row ' + row);
    }
    references.add(reference);
    if (sheetDate(date) === yesterday) collections[method] += cents(amount);
  }

  const pending = payments.filter(({ cells }) => truthy(cells[5]) && !clean(cells[6]));
  pending.sort((a, b) => sheetDate(a.cells[4]).localeCompare(sheetDate(b.cells[4])) || a.row - b.row);
  for (const { cells, row } of pending) {
    const [id, amount, rawMethod, rawReference, date] = cells;
    const requestedPlan = clean(cells[9]);
    const member = members.get(clean(id).toUpperCase());
    const total = cents(amount);
    const method = clean(rawMethod).toUpperCase();
    const ref = clean(rawReference).toUpperCase();
    const reference = method + ':' + ref;
    const paidOn = sheetDate(date);
    const terms = member && member.balance === 0 ? renewalTerms(member, requestedPlan) : null;
    let problem = '';
    if (!member) problem = 'Unknown Member ID.';
    else if (!(total > 0) || !Object.hasOwn(collections, method) || !ref) {
      problem = 'Enter a positive amount, Cash or UPI, and a unique reference.';
    } else if (!paidOn || paidOn > today || (paidOn < member.start && (!policy || !member.balance)) ||
               (member.lastPayment && paidOn < member.lastPayment)) {
      problem = 'Payment date is invalid or earlier than this member\'s last applied payment.';
    } else if (references.has(reference)) problem = 'Payment reference already used for this method.';
    else if (requestedPlan && member.balance) {
      problem = 'Leave Renewal Plan blank for joining payments.';
    } else if (requestedPlan && member.credit && planKey(requestedPlan) !== planKey(terms.name)) {
      problem = 'Renewal Plan must match the renewal already in progress.';
    } else if (requestedPlan && !member.credit && member.nextPlan &&
               planKey(requestedPlan) !== planKey(member.nextPlan)) {
      problem = 'Renewal Plan in Payments and Next Plan in Members must match.';
    } else if (!member.balance && !terms) {
      problem = 'Renewal plan is unavailable. Check the selected plan and its Active setting in Plans.';
    } else if (total > (member.balance || terms.fee - member.credit)) {
      problem = 'Amount exceeds the open charge. Review before processing.';
    } else if (policy && !member.balance && member.credit + total === terms.fee &&
      !sheetDate(addMonths(member.expiry >= paidOn ? member.expiry : paidOn, terms.months))) {
      problem = 'Renewal expiry is outside the supported date range.';
    }
    if (problem) {
      write(range('Payments', 'G', 'I', row), ['ERROR', problem, '']);
      problems.push('Payments row ' + row + ': ' + problem);
      continue;
    }

    let note;
    if (member.balance > 0) {
      member.balance -= total;
      note = 'Joining fee balance ' + currency(member.balance);
    } else {
      member.credit += total;
      note = terms.name + ' renewal balance ' + currency(terms.fee - member.credit);
      if (member.credit === terms.fee) {
        if (policy && paidOn > dayAfter(member.expiry, 1)) {
          member.membershipStart = paidOn;
          member.membershipStartUpdated = true;
        }
        member.expiry = addMonths(member.expiry >= paidOn ? member.expiry : paidOn, terms.months);
        member.plan = terms.name;
        member.fee = terms.fee;
        member.months = terms.months;
        member.credit = 0;
        member.renewal = null;
        member.planUpdated = true;
        if (member.nextPlan && planKey(member.nextPlan) === planKey(terms.name)) {
          member.nextPlan = '';
          member.clearNextPlan = true;
        }
        note = 'Renewed through ' + member.expiry + ' (' + member.plan + ')';
      } else {
        member.renewal = terms;
      }
      member.renewalUpdated = true;
    }
    member.lastPayment = paidOn;
    references.add(reference);
    changed.add(member);
    write(range('Payments', 'G', 'I', row), ['PROCESSED', note, stamp]);
    if (paidOn === yesterday) collections[method] += total;
    processed++;
  }

  if (policy) {
    for (const member of members.values()) {
      const status = membershipStatus(member);
      const payment = paymentStatus(member);
      if (member.isNew) {
        write(range('Members', 'R', 'V', member.row), [member.timestamp, member.email, status, payment, member.start]);
      } else {
        if (member.storedStatus !== status || member.storedPaymentStatus !== payment) {
          write(range('Members', 'T', 'U', member.row), [status, payment]);
        }
        if (member.membershipStartUpdated) write('Members!V' + member.row, [member.membershipStart]);
      }
    }
  }

  for (const member of changed) {
    const { row, renewal } = member;
    const renewalCells = renewal ? [renewal.name, renewal.fee / 100, renewal.months] : ['', '', ''];
    if (member.isNew) {
      write(range('Members', 'A', 'Q', row), [
        member.id, member.name, member.phone, member.plan, member.start, member.expiry,
        member.optedIn, member.balance / 100, member.credit / 100, member.fee / 100,
        member.months, member.signupKey, member.lastPayment, member.nextPlan, ...renewalCells,
      ]);
    } else {
      write('Members!F' + row, [member.expiry]);
      write(range('Members', 'H', 'I', row), [member.balance / 100, member.credit / 100]);
      write('Members!M' + row, [member.lastPayment]);
      if (member.planUpdated) {
        write('Members!D' + row, [member.plan]);
        write(range('Members', 'J', 'K', row), [member.fee / 100, member.months]);
      }
      if (member.clearNextPlan) write('Members!N' + row, ['']);
      if (member.renewalUpdated) write(range('Members', 'O', 'Q', row), renewalCells);
    }
  }

  const existing = new Map();
  for (const { cells, row } of items(data.Notifications)) {
    const key = clean(cells[0]);
    if (!key || existing.has(key)) throw new Error('Invalid or duplicate notification key at row ' + row);
    existing.set(key, { row, status: clean(cells[3]) });
  }
  let nextNoticeRow = data.Notifications.length + 1;
  function reserve(key, channel, payload) {
    const previous = existing.get(key);
    if (previous && previous.status !== 'RETRY') return;
    const row = previous?.row ?? nextNoticeRow++;
    existing.set(key, { row, status: 'RESERVED' });
    write(range('Notifications', 'A', 'F', row), [key, channel, today, 'RESERVED', '', '']);
    notices.push({ channel, row, ...payload });
  }

  if (config.sendWhatsApp && hour >= config.reminderHour) {
    const target = dayAfter(today, 2);
    for (const member of members.values()) {
      if (!member.optedIn || member.expiry !== target || (policy && membershipStatus(member) !== 'Active')) continue;
      if (!member.phone) {
        problems.push('Members row ' + member.row + ': opted in with invalid WhatsApp number.');
        continue;
      }
      reserve('WA|' + member.id + '|' + target, 'WHATSAPP', {
        body: {
          messaging_product: 'whatsapp', to: member.phone, type: 'template',
          template: {
            name: config.whatsapp.template, language: { code: config.whatsapp.language },
            components: [{ type: 'body', parameters: [member.name, target]
              .map(text => ({ type: 'text', text })) }],
          },
        },
      });
    }
  }

  const enquiryFollowUps = [];
  let enquiriesInitialized = 0;
  for (const { cells, row } of items(data.Enquiries)) {
    const [timestamp, fullName, , , interestedPlan, followUpDate, , , existingStatus] = cells;
    const name = clean(fullName);
    if (!clean(timestamp) || !name) continue;
    const status = clean(existingStatus);
    if (!status) {
      write('Enquiries!I' + row, ['New']);
      enquiriesInitialized++;
    }
    if (['joined', 'not interested'].includes(status.toLowerCase())) continue;
    const due = sheetDate(followUpDate);
    if (due && due <= today) {
      enquiryFollowUps.push({ row, name, plan: clean(interestedPlan), due, status: status || 'New' });
    }
  }

  if (config.sendEmail && hour >= config.reportHour) {
    const list = [...members.values()];
    const active = list.filter(member => policy ? membershipStatus(member) === 'Active' : member.start <= today && member.expiry >= today);
    const upcoming = active.filter(member => member.expiry <= dayAfter(today, 7))
      .sort((a, b) => a.expiry.localeCompare(b.expiry));
    const expired = list.filter(member => policy ? membershipStatus(member) === 'Expired' : member.expiry < today)
      .sort((a, b) => b.expiry.localeCompare(a.expiry));
    const followUpRow = member => {
      const daysLeft = (Date.parse(member.expiry) - Date.parse(today)) / DAY;
      const timing = daysLeft === 0 ? 'today' : daysLeft > 0
        ? 'in ' + daysLeft + (daysLeft === 1 ? ' day' : ' days')
        : -daysLeft + (daysLeft === -1 ? ' day ago' : ' days ago');
      return '  ' + member.id + ' | ' + member.name + ' | ' + member.expiry + ' (' + timing + ')';
    };
    const pendingPayments = [];
    const expiredRenewalQuotes = [];
    for (const member of list) {
      if (member.start > today) continue;
      if (member.balance > 0) {
        pendingPayments.push({ member, amount: member.balance, detail: 'Joining balance | joined ' + member.start });
        continue;
      }
      if (!member.credit && member.expiry >= today) continue;
      const terms = renewalTerms(member);
      if (!terms) {
        problems.push('Members row ' + member.row + ': renewal fee unavailable. Check Plans.');
        continue;
      }
      if (member.credit > 0) {
        const lastPaid = member.lastPayment ? ' | last payment ' + member.lastPayment : '';
        pendingPayments.push({
          member, amount: terms.fee - member.credit, detail: 'Renewal balance (' + terms.name + ')' + lastPaid,
        });
      } else {
        expiredRenewalQuotes.push({ member, amount: terms.fee, detail: 'Renewal quote (' + terms.name + ')' });
      }
    }
    const paymentLine = ({ member, amount, detail }) =>
      '  ' + member.id + ' | ' + member.name + ' | ' + currency(amount) + ' | ' + detail;
    const pendingTotal = pendingPayments.reduce((sum, entry) => sum + entry.amount, 0);
    const dueToday = enquiryFollowUps.filter(enquiry => enquiry.due === today);
    const overdue = enquiryFollowUps.filter(enquiry => enquiry.due < today)
      .sort((a, b) => a.due.localeCompare(b.due));
    const enquiryLine = ({ row, name, plan, due, status }) =>
      '  Enquiries row ' + row + ' | ' + name + ' | ' + (plan || 'Plan undecided') + ' | ' + due + ' | ' + status;
    const attention = payments.filter(({ cells }) => cells[6] === 'ERROR').length;
    const unresolved = items(data.Notifications)
      .filter(({ cells }) => ['RESERVED', 'FAILED', 'UNKNOWN'].includes(cells[3])).length;
    const lines = [
      config.gymName + ' | ' + today,
      '',
      'Active memberships: ' + active.length,
      '',
      'Expiring today or in the next 7 days: ' + upcoming.length,
      ...(upcoming.length ? upcoming.map(followUpRow) : ['  None']),
      '',
      'Expired memberships: ' + expired.length,
      ...(expired.length ? expired.map(followUpRow) : ['  None']),
      '',
      'Pending payments: ' + currency(pendingTotal) + ' across ' + pendingPayments.length + ' member(s)',
      ...(pendingPayments.length ? pendingPayments.map(paymentLine) : ['  None']),
      '',
      'Expired memberships with renewal not started: ' + expiredRenewalQuotes.length,
      ...(expiredRenewalQuotes.length ? expiredRenewalQuotes.map(paymentLine) : ['  None']),
      '',
      'Enquiry follow-ups due today: ' + dueToday.length,
      ...(dueToday.length ? dueToday.map(enquiryLine) : ['  None']),
      '',
      'Overdue enquiry follow-ups: ' + overdue.length,
      ...(overdue.length ? overdue.map(enquiryLine) : ['  None']),
      '',
      'Collections for ' + yesterday,
      '  Cash: ' + currency(collections.CASH),
      '  UPI: ' + currency(collections.UPI),
      '  Total: ' + currency(collections.CASH + collections.UPI),
      '',
      'Existing payment rows with ERROR: ' + attention,
      'Notifications to review: ' + unresolved,
      ...problems,
    ];
    reserve('EMAIL|' + today, 'EMAIL', {
      subject: config.gymName + ' daily report | ' + today,
      text: lines.join('\n'),
    });
  }

  return [{ json: {
    dryRun: config.dryRun,
    updates: writes,
    notices,
    summary: { today, added, processed, enquiriesInitialized, notifications: notices.length, problems,
      ...(policy && { duplicateSignups, returningSignups, rejectedSignups, previouslyFlaggedSignups,
        businessStatus: problems.length || previouslyFlaggedSignups ? 'REVIEW_REQUIRED' : 'OK' }) },
  } }];
}
