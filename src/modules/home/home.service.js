const crypto = require('crypto');
const Product = require('../../models/product.model');
const Inventory = require('../../models/inventory.model');
const { cached, cacheGet } = require('../../config/redis');
const storesService = require('../stores/stores.service');
const categoriesService = require('../categories/categories.service');
const { toListItem } = require('../products/products.service');

const HOME_VERSION_KEY = 'qb:home:ver';
const HOME_TRENDING_TTL_SEC = 20;

/**
 * The app's home screen: categories, nearby open stores and trending products
 * from those stores. This is the most called API in the app (every app open).
 */
async function getHomeFeed({ lat, lng }) {
  const [categories, stores, ver] = await Promise.all([
    categoriesService.listCategories(),
    storesService.getNearbyStores({ lat, lng }),
    cacheGet(HOME_VERSION_KEY),
  ]);
  const openStores = stores.filter((s) => s.isOpen);

  let trendingProducts = [];
  if (openStores.length > 0) {
    const storeIds = openStores.map((s) => s.id);
    const storeHash = crypto.createHash('sha1').update(storeIds.join(',')).digest('hex').slice(0, 12);
    const trendingKey = `qb:home:trending:v${ver || 0}:${storeHash}`;

    const trending = await cached(trendingKey, HOME_TRENDING_TTL_SEC, async () => {
      return Product.find({
        vendorId: { $in: storeIds },
        status: 'active',
      })
        .select('name price mrp images categoryId')
        .sort({ popularityScore: -1 })
        .limit(20)
        .lean();
    });

    // Always read live stock from MongoDB so stock freshness is never stale.
    const invDocs = await Inventory.find({ productId: { $in: trending.map((p) => p._id) } })
      .select('productId stock')
      .lean();
    const invByProductId = new Map(invDocs.map((inv) => [String(inv.productId), inv]));

    trendingProducts = trending.map((p) => toListItem(p, invByProductId.get(String(p._id))));
  }

  return {
    categories,
    stores: openStores.slice(0, 10),
    trendingProducts,
  };
}

module.exports = { getHomeFeed, HOME_VERSION_KEY };
