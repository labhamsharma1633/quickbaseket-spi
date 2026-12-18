const { Types } = require('mongoose');
const config = require('../../config');
const User = require('../../models/user.model');
const Product = require('../../models/product.model');
const { cached } = require('../../config/redis');
const { haversineKm, deliveryFeeForKm } = require('../../utils/geo');
const { badRequest, notFound } = require('../../utils/http-error');

const STORES_CATALOG_KEY = 'qb:stores:catalog:v1';
const STORES_TTL_SEC = 20;

function storeProfileCacheKey(storeId) {
  return `qb:store:profile:${storeId}`;
}

function parseLatLng(query) {
  const lat = Number(query.lat);
  const lng = Number(query.lng);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    throw badRequest('valid lat and lng are required');
  }
  return { lat, lng };
}

async function getActiveStoresCatalog() {
  return cached(STORES_CATALOG_KEY, STORES_TTL_SEC, async () => {
    const [vendors, counts] = await Promise.all([
      User.find({ role: 'vendor', isActive: true })
        .select('storeName storeAddress storeLat storeLng storeRadiusKm isOpen rating')
        .lean(),
      Product.aggregate([
        { $match: { status: 'active' } },
        { $group: { _id: '$vendorId', count: { $sum: 1 } } },
      ]),
    ]);
    const countByVendor = new Map(counts.map((c) => [String(c._id), c.count]));

    return vendors.map((v) => ({
      id: String(v._id),
      name: v.storeName,
      address: v.storeAddress,
      lat: v.storeLat,
      lng: v.storeLng,
      radiusKm: v.storeRadiusKm || config.deliveryRadiusKm,
      isOpen: v.isOpen,
      rating: v.rating,
      productCount: countByVendor.get(String(v._id)) || 0,
    }));
  });
}

/**
 * Stores that deliver to the given location, nearest first.
 * A store delivers to a customer if the customer is inside the store's own storeRadiusKm.
 */
async function getNearbyStores({ lat, lng }) {
  const catalog = await getActiveStoresCatalog();

  const result = [];
  for (const s of catalog) {
    const distanceKm = haversineKm(lat, lng, s.lat, s.lng);
    if (distanceKm > s.radiusKm) continue;

    result.push({
      id: s.id,
      name: s.name,
      address: s.address,
      distanceKm: Math.round(distanceKm * 10) / 10,
      deliveryFee: deliveryFeeForKm(distanceKm),
      isOpen: s.isOpen,
      rating: s.rating,
      productCount: s.productCount,
    });
  }

  result.sort((a, b) => a.distanceKm - b.distanceKm);
  return result;
}

async function getStoreProfile(storeId) {
  if (!Types.ObjectId.isValid(storeId)) throw notFound('Store not found');
  const profile = await cached(storeProfileCacheKey(storeId), STORES_TTL_SEC, async () => {
    const v = await User.findById(storeId)
      .select(
        'role isActive storeName storeAddress storeLat storeLng isOpen rating ratingCount storeDescription storeGallery openingHours',
      )
      .lean();
    if (!v || v.role !== 'vendor' || !v.isActive) return null;
    return {
      id: String(v._id),
      name: v.storeName,
      address: v.storeAddress,
      lat: v.storeLat,
      lng: v.storeLng,
      isOpen: v.isOpen,
      rating: v.rating,
      ratingCount: v.ratingCount,
      description: v.storeDescription,
      gallery: v.storeGallery,
      openingHours: (v.openingHours || []).map((h) => ({
        day: h.day,
        open: h.open,
        close: h.close,
      })),
    };
  });
  if (!profile) throw notFound('Store not found');
  return profile;
}

module.exports = {
  parseLatLng,
  getNearbyStores,
  getStoreProfile,
  STORES_CATALOG_KEY,
  storeProfileCacheKey,
};
