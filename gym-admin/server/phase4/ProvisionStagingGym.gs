/**
 * Run from an authorized, disposable Google Apps Script project.
 * Create a separate project for each gym and fill in this configuration first.
 * This script only opens IDs it created and saved in its own project properties.
 */
const SETUP = {
  gymId: '',
  gymName: '',
  planNames: [],
  // Optional email for the application's approved staging service account.
  stagingReader: '',
};

function provisionStagingGym() {
  if (!/^[a-f0-9]{24}$/i.test(SETUP.gymId) || !SETUP.gymName || !SETUP.planNames.length) {
    throw new Error('Set the staging gym ID, name and active membership plan names.');
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const properties = PropertiesService.getScriptProperties();
    const previousGym = properties.getProperty('gymId');
    if (previousGym && previousGym !== SETUP.gymId) throw new Error('Use a separate script project for this gym.');
    properties.setProperty('gymId', SETUP.gymId);
    const prefix = 'STAGING · ' + SETUP.gymName;
    const workbook = resource(properties, 'workbook', id => SpreadsheetApp.openById(id),
      () => SpreadsheetApp.create(prefix + ' · Tracker'));
    workbook.setSpreadsheetTimeZone('Asia/Kolkata').setSpreadsheetLocale('en_IN');
    const signup = resource(properties, 'signup', id => FormApp.openById(id),
      () => FormApp.create(prefix + ' · Signup', false));
    const enquiry = resource(properties, 'enquiry', id => FormApp.openById(id),
      () => FormApp.create(prefix + ' · Enquiry', false));

    ensureItems(signup, [
      ['Full Name', 'text'], ['WhatsApp Number', 'text'], ['Email Address', 'text'],
      ['Membership Plan', 'list', SETUP.planNames], ['Joining Date', 'date'],
      ['WhatsApp Opt-in', 'choice', ['Yes','No']], ['Terms and Conditions', 'choice', ['I agree']],
    ]);
    ensureItems(enquiry, [
      ['Full Name','text'], ['Mobile Number','text'], ['Visit Date','date'],
      ['Interested Plan','list', SETUP.planNames], ['Notes','text',null,false],
      ['WhatsApp Follow-up Permission','choice',['Yes','No']],
    ]);

    // Rename the real linked tabs. Creating similarly named blank tabs would lose responses.
    connectForm(properties, signup, workbook, 'Signups',
      ['Processing Status','Error Reason','Processed At','Member ID']);
    connectForm(properties, enquiry, workbook, 'Enquiries', ['Status']);
    const managed = {
      Plans: ['Plan', 'Duration (Months)', 'Fee (INR)', 'Active'],
      'Managed Members': ['Member ID', 'Full Name', 'Phone', 'Email Address', 'Source', 'Membership ID', 'Membership Status', 'Payment Status', 'Archived'],
      'Managed Memberships': ['Membership ID', 'Member ID', 'Plan', 'Starts On', 'Expires On', 'Status', 'Payment Status', 'Total INR', 'Paid INR', 'Due INR'],
      'Managed Payments': ['Payment ID', 'Member ID', 'Membership ID', 'Amount INR', 'Method', 'Payment Date', 'Reference', 'Verification Status'],
      'Managed Sync': ['Revision', 'Projection Hash'],
    };
    Object.keys(managed).forEach(name => {
      const sheet = workbook.getSheetByName(name) || workbook.insertSheet(name);
      ensureHeaders(sheet, managed[name]);
    });
    const sync = workbook.getSheetByName('Managed Sync');
    if (sync.getRange('A2').isBlank()) sync.getRange('A2').setValue(0);

    if (SETUP.stagingReader) {
      workbook.addEditor(SETUP.stagingReader);
      signup.addEditor(SETUP.stagingReader);
      enquiry.addEditor(SETUP.stagingReader);
    }
    signup.setPublished(true);
    enquiry.setPublished(true);
    const result = { sheetId: workbook.getId(), signupFormId: signup.getId(), enquiryFormId: enquiry.getId(), signupUrl: signup.getPublishedUrl(),
      enquiryUrl: enquiry.getPublishedUrl() };
    Object.entries(result).forEach(([key,value]) => properties.setProperty('result:'+key,value));
    return result;
  } finally {
    lock.releaseLock();
  }
}

function resource(properties, key, open, create) {
  const existing = properties.getProperty(key);
  if (existing) return open(existing);
  const item = create();
  properties.setProperty(key, item.getId());
  return item;
}

function ensureItems(form, fields) {
  const existing = new Set(form.getItems().map(item => item.getTitle()));
  fields.forEach(([title, type, options, required]) => {
    if (existing.has(title)) return;
    let item;
    if (type === 'date') item = form.addDateItem().setIncludesYear(true);
    else if (type === 'list') item = form.addListItem().setChoiceValues(options);
    else if (type === 'choice') item = form.addMultipleChoiceItem().setChoiceValues(options);
    else item = form.addTextItem();
    item.setTitle(title).setRequired(required !== false);
  });
}

function connectForm(properties, form, workbook, name, columns) {
  const destination = form.getDestinationId();
  const key = 'tab:' + name;
  if (destination && destination !== workbook.getId()) throw new Error(name + ' points to a different workbook.');
  if (!destination) {
    const previous = workbook.getSheets().map(sheet => sheet.getSheetId());
    properties.setProperty('previous:' + name, JSON.stringify(previous));
    form.setDestination(FormApp.DestinationType.SPREADSHEET, workbook.getId());
  }
  const saved = properties.getProperty(key);
  let sheet = saved ? workbook.getSheets().find(item => String(item.getSheetId()) === saved) : null;
  if (!sheet) {
    const previous = JSON.parse(properties.getProperty('previous:' + name) || '[]');
    for (let i = 0; i < 15 && !sheet; i++) {
      const candidates = workbook.getSheets().filter(item => !previous.includes(item.getSheetId()) && item.getFormUrl());
      if (candidates.length === 1) sheet = candidates[0];
      else if (candidates.length > 1) throw new Error('Confirm which tab belongs to ' + name + ' before continuing.');
      else Utilities.sleep(400);
    }
    if (!sheet) throw new Error('Wait for the Google Forms tab and run the same setup again.');
    properties.setProperty(key, String(sheet.getSheetId()));
  }
  const conflict = workbook.getSheetByName(name);
  if (conflict && conflict.getSheetId() !== sheet.getSheetId()) throw new Error('A different tab already uses ' + name + '.');
  sheet.setName(name);
  const headers = sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn())).getValues()[0];
  const missing = columns.filter(column => !headers.includes(column));
  if (missing.length) sheet.getRange(1, sheet.getLastColumn()+1, 1, missing.length).setValues([missing]);
}

function ensureHeaders(sheet, headings) {
  const range = sheet.getRange(1, 1, 1, headings.length);
  const current = range.getValues()[0];
  if (current.every(value => value === '')) range.setValues([headings]);
  else if (JSON.stringify(current) !== JSON.stringify(headings)) throw new Error('Review changed headings on ' + sheet.getName() + '.');
}
