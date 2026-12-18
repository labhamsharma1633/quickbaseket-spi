const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../../config');
const User = require('../../models/user.model');
const { badRequest, unauthorized } = require('../../utils/http-error');

function signToken(user) {
  return jwt.sign({ sub: String(user._id), role: user.role }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn,
  });
}

function publicUser(user) {
  return {
    id: String(user._id),
    name: user.name,
    phone: user.phone,
    role: user.role,
    walletBalance: user.walletBalance,
  };
}

async function register({ name, phone, password } = {}) {
  if (typeof name !== 'string' || typeof phone !== 'string' || typeof password !== 'string') {
    throw badRequest('name, phone and password are required');
  }
  const cleanName = name.trim();
  if (!cleanName || cleanName.length > 100) throw badRequest('name must be 1 to 100 characters');
  if (!/^\d{10}$/.test(phone)) throw badRequest('phone must be 10 digits');
  if (password.length < 8 || password.length > 128) {
    throw badRequest('password must be 8 to 128 characters');
  }

  const exists = await User.findOne({ phone }).select('_id').lean();
  if (exists) throw badRequest('phone already registered');

  const passwordHash = await bcrypt.hash(password, 10);
  const user = await User.create({ name: cleanName, phone, passwordHash, role: 'customer' });
  return { token: signToken(user), user: publicUser(user) };
}

async function login({ phone, password } = {}) {
  if (typeof phone !== 'string' || typeof password !== 'string' || !phone || !password) {
    throw badRequest('phone and password are required');
  }
  const user = await User.findOne({ phone });
  if (!user || !user.isActive) throw unauthorized('Invalid phone or password');
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) throw unauthorized('Invalid phone or password');
  return { token: signToken(user), user: publicUser(user) };
}

module.exports = { register, login, publicUser };
