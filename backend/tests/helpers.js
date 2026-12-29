const crypto = require('crypto');
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');
const Session = require('../src/models/Session');
const LoginHistory = require('../src/models/LoginHistory');
const Account = require('../src/models/Account');
const Transaction = require('../src/models/Transaction');
const LedgerEntry = require('../src/models/LedgerEntry');
const ReconciliationRun = require('../src/models/ReconciliationRun');
const IdempotencyKey = require('../src/models/IdempotencyKey');
const Beneficiary = require('../src/models/Beneficiary');
const Notification = require('../src/models/Notification');
const notificationService = require('../src/services/notification.service');

const PASSWORD = 'Passw0rdOK';
const userBody = (over = {}) => ({ name: 'Asha Rao', email: `u${Math.random().toString(36).slice(2)}@example.com`, password: PASSWORD, ...over });

async function clearAll() {
  await notificationService.flush();   // let any background notification writes finish first, or they could land after the clean-up
  await Promise.all([User.deleteMany({}), Session.deleteMany({}), LoginHistory.deleteMany({}), Account.deleteMany({}), Transaction.deleteMany({}),
    // The ledger refuses deletes through Mongoose (that is the point), so tests clean it with the raw driver.
    LedgerEntry.collection.deleteMany({}), ReconciliationRun.deleteMany({}), IdempotencyKey.deleteMany({}), Beneficiary.deleteMany({}), Notification.deleteMany({})]);
}
// Pull one cookie's raw value out of a response
const cookieValue = (res, name) => {
  const c = (res.headers['set-cookie'] || []).find((x) => x.startsWith(`${name}=`));
  return c ? c.split(';')[0].slice(name.length + 1) : undefined;
};
const rawCookie = (res, name) => (res.headers['set-cookie'] || []).find((x) => x.startsWith(`${name}=`));

async function registerUser(over) {
  const body = userBody(over);
  const res = await request(app).post('/api/auth/register').send(body);
  return { body, res, access: cookieValue(res, 'lb_access'), refresh: cookieValue(res, 'lb_refresh') };
}
// A fresh Idempotency-Key per call (every money request must carry one).
const idemKey = () => crypto.randomUUID();
const withCookies = (req, { access, refresh }) => req.set('Cookie', [access && `lb_access=${access}`, refresh && `lb_refresh=${refresh}`].filter(Boolean));

module.exports = { idemKey, app, request, mongoose, User, Session, LoginHistory, Account, Transaction, LedgerEntry, ReconciliationRun, IdempotencyKey, Beneficiary, Notification, PASSWORD, userBody, clearAll, cookieValue, rawCookie, registerUser, withCookies };
