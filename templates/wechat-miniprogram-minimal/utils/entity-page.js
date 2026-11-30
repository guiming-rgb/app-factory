const store = require("./entity-store");
const actions = require("./entity-actions");
const { formatValue, parseInput, field, firstImage, rowView, statusLabel } = require("./entity-format");
const schema = require("../generated/app_schema");
const statistics = require("./entity-statistics");
const coupons = require("./entity-coupons");
const weather = require("./weather");
const nicknames = require("./nicknames");

/**
 * 页面逻辑只写一份。生成的页面只声明绑定哪个实体、有哪些动作。
 */
store.register(schema.entities, schema.seed());

const PAGE_SIZE = 20;

function entityOf(config, options) {
  if (config.entity) return schema.entities[config.entity];
  return store.byTable(options.table);
}

function detailUrl(entity, id) {
  return entity.detailPage
    ? `/${entity.detailPage}?id=${id}`
    : `/pages/entity-detail/entity-detail?table=${entity.table}&id=${id}`;
}

function formUrl(entity, query) {
  const base = entity.formPage ? `/${entity.formPage}` : "/pages/entity-form/entity-form";
  const params = Object.assign(entity.formPage ? {} : { table: entity.table }, query || {});
  const text = Object.keys(params).map((key) => `${key}=${encodeURIComponent(params[key])}`).join("&");
  return text ? `${base}?${text}` : base;
}

function listUrl(entity, query) {
  const base = entity.listPage ? `/${entity.listPage}` : `/pages/entity-list/entity-list?table=${entity.table}`;
  const text = Object.keys(query).map((key) => `${key}=${encodeURIComponent(query[key])}`).join("&");
  return `${base}${base.includes("?") ? "&" : "?"}${text}`;
}

/** 隐私同意只在入口页弹一次 */
const privacy = {
  checkPrivacy() {
    const app = getApp();
    this.setData({ showPrivacy: !(app && app.globalData && app.globalData.privacyAccepted) });
  },
  onPrivacyAccept() {
    const app = getApp();
    if (app && app.globalData) app.globalData.privacyAccepted = true;
    wx.setStorageSync("privacy_accepted", true);
    this.setData({ showPrivacy: false });
  }
};

function setTitle(title) {
  if (title) wx.setNavigationBarTitle({ title });
}

function failed(page, error) {
  page.setData({ loading: false, error: error.message || "加载失败" });
}

/** 查询参数里除了 table、id 都当过滤条件或预填值 */
function queryFields(options) {
  const out = {};
  Object.keys(options || {}).forEach((key) => {
    if (key !== "table" && key !== "id") out[key] = decodeURIComponent(options[key]);
  });
  return out;
}

function listPage(config) {
  return {
    ...privacy,
    data: { showPrivacy: false, rows: [], loading: true, error: "", search: "", searchable: false, canCreate: true, isGrid: config.grid === true, localMode: !store.isCloud(), total: "", showFooter: false, filters: [], filterValues: {} },
    onLoad(options) {
      this.entity = entityOf(config, options);
      this.where = queryFields(options);
      this.rawRows = [];
      // 筛选：每个可选字段一排选项，点一个只看这类，再点一次取消
      this.filterValues = {};
      this.setData({
        filters: (config.filters || [])
          .map((name) => field(this.entity, name))
          .filter((item) => item && Array.isArray(item.options) && item.options.length > 0)
          .map((item) => ({ name: item.name, options: item.options.map((value) => ({ value, label: statusLabel(value) })) }))
      });
      this.setData({
        searchable: this.entity.searchFields.length > 0,
        canCreate: config.canCreate !== false && !this.entity.readOnly,
        showFooter: Boolean(config.cart)
      });
      setTitle(config.title || this.entity.label);
      this.checkPrivacy();
    },
    onShow() {
      return this.load();
    },
    onPullDownRefresh() {
      return this.load().then(() => wx.stopPullDownRefresh());
    },
    onReachBottom() {
      return this.loadMore();
    },
    /** 范围过滤：只看自己的、只看关注的人的。返回 null 表示范围里没有对象 */
    async loadScope() {
      const where = Object.assign({}, this.where, this.filterValues || {});
      if (config.mine && store.isCloud()) {
        const me = store.currentUserId();
        if (!me) return null;
        where[this.entity.ownerField] = me;
      }
      if (!config.within) return { where, whereIn: {} };
      const source = store.byTable(config.within.table);
      if (!source) return null;
      const values = [];
      for (const row of await statistics.createScope().rows(source)) {
        const value = row[config.within.value];
        if (value !== null && value !== undefined && value !== "" && !values.includes(String(value))) values.push(String(value));
      }
      return values.length > 0 ? { where, whereIn: { [config.within.field]: values } } : null;
    },
    async load() {
      this.setData({ loading: true, error: "" });
      try {
        this.scope = await this.loadScope();
        const rows = this.scope ? await store.list(this.entity, {
          where: this.scope.where,
          whereIn: this.scope.whereIn,
          search: this.data.search,
          orderBy: config.orderBy,
          ascending: config.ascending,
          limit: PAGE_SIZE
        }) : [];
        this.rawRows = rows;
        await this.render();
      } catch (error) {
        failed(this, error);
      }
    },
    async loadMore() {
      if (!this.scope || this.rawRows.length % PAGE_SIZE !== 0 || this.rawRows.length === 0) return;
      try {
        const rows = await store.list(this.entity, {
          where: this.scope.where,
          whereIn: this.scope.whereIn,
          search: this.data.search,
          orderBy: config.orderBy,
          ascending: config.ascending,
          limit: PAGE_SIZE,
          offset: this.rawRows.length
        });
        this.rawRows = this.rawRows.concat(rows);
        await this.render();
      } catch (error) {
        failed(this, error);
      }
    },
    async render() {
      const rowActions = config.rowActions || [];
      const scope = statistics.createScope();
      const rows = await Promise.all(this.rawRows.map(async (row) => Object.assign(rowView(this.entity, row, await scope.derived(this.entity, row)), {
        actions: rowActions
          .map((action, index) => ({ label: action.label, index, visible: actions.isVisible(action, row) }))
          .filter((action) => action.visible)
      })));
      const patch = { rows, loading: false };
      if (config.cart) {
        const sum = this.rawRows.reduce((total, row) =>
          total + (Number(row[config.cart.priceField]) || 0) * (Number(row[config.cart.quantityField]) || 1), 0);
        patch.total = sum.toFixed(2);
      }
      this.setData(patch);
    },
    onSearchInput(event) {
      this.setData({ search: event.detail.value });
      return this.load();
    },
    onTapFilter(event) {
      const { name, value } = event.currentTarget.dataset;
      if (this.filterValues[name] === value) delete this.filterValues[name];
      else this.filterValues[name] = value;
      this.setData({ filterValues: Object.assign({}, this.filterValues) });
      return this.load();
    },
    onTapRow(event) {
      wx.navigateTo({ url: detailUrl(this.entity, event.currentTarget.dataset.id) });
    },
    onTapAdd() {
      wx.navigateTo({ url: formUrl(this.entity, this.where) });
    },
    async onTapRowAction(event) {
      const { id, index } = event.currentTarget.dataset;
      const row = this.rawRows.find((item) => String(item.id) === String(id));
      const changed = await actions.run(config.rowActions[index], this.entity, row, schema.tabPages);
      if (changed) await this.load();
    },
    onTapCheckout() {
      actions.open(config.cart.checkoutPage, schema.tabPages);
    }
  };
}

function detailPage(config) {
  return {
    data: { view: null, loading: true, error: "", actions: [], canEdit: false, localMode: !store.isCloud() },
    onLoad(options) {
      this.entity = entityOf(config, options);
      this.itemId = options.id;
      this.setData({ canEdit: !this.entity.readOnly });
      setTitle(config.title || this.entity.label);
    },
    onShow() {
      return this.load();
    },
    async load() {
      this.setData({ loading: true, error: "" });
      try {
        const row = await store.get(this.entity, this.itemId);
        this.row = row;
        const derived = row ? await statistics.createScope().derived(this.entity, row) : {};
        this.setData({ loading: false, view: row ? this.buildView(row, derived) : null, actions: this.buildActions(row) });
      } catch (error) {
        failed(this, error);
      }
    },
    buildActions(row) {
      if (!row) return [];
      return (config.actions || [])
        .map((action, index) => ({ label: action.label, index, visible: actions.isVisible(action, row) }))
        .filter((action) => action.visible);
    },
    buildView(row, derived) {
      const entity = this.entity;
      const hidden = [entity.titleField, entity.priceField, entity.statusField];
      const images = entity.fields
        .filter((item) => item.kind === "image" || item.kind === "gallery")
        .reduce((urls, item) => urls.concat(row[item.name] || []), [])
        .filter(Boolean);
      return {
        images,
        videoUrl: entity.videoField ? row[entity.videoField] || "" : "",
        title: row[entity.titleField] || "未命名",
        price: entity.priceField ? (derived[entity.priceField] ? derived[entity.priceField].value : formatValue(field(entity, entity.priceField), row[entity.priceField])) : "",
        priceLabel: entity.priceField && derived[entity.priceField] ? derived[entity.priceField].label : "",
        status: entity.statusField && row[entity.statusField] ? statusLabel(row[entity.statusField]) : "",
        fields: entity.fields
          .filter((item) => (item.inForm || derived[item.name]) && !hidden.includes(item.name) && item.kind !== "image" && item.kind !== "gallery")
          .map((item) => ({ name: item.name, label: derived[item.name] ? derived[item.name].label : item.label, value: derived[item.name] ? derived[item.name].value : formatValue(item, row[item.name]) })),
        children: entity.children.map((child, index) => ({ label: child.label, index }))
      };
    },
    async onTapAction(event) {
      const action = config.actions[event.currentTarget.dataset.index];
      const changed = await actions.run(action, this.entity, this.row, schema.tabPages);
      if (changed) await this.load();
    },
    onTapChild(event) {
      const child = this.entity.children[event.currentTarget.dataset.index];
      const target = store.byTable(child.table);
      wx.navigateTo({ url: listUrl(target, { [child.foreignKey]: this.itemId }) });
    },
    onTapEdit() {
      wx.navigateTo({ url: formUrl(this.entity, { id: this.itemId }) });
    },
    onTapDelete() {
      wx.showModal({
        title: `删除这条${this.entity.label}？`,
        content: "删除后无法恢复",
        success: async (res) => {
          if (!res.confirm) return;
          await store.remove(this.entity, this.itemId);
          wx.navigateBack();
        }
      });
    }
  };
}

function formPage(config) {
  return {
    data: { fields: [], saving: false, error: "", loading: false, localMode: !store.isCloud() },
    async onLoad(options) {
      this.entity = entityOf(config, options);
      this.itemId = options.id || "";
      setTitle(config.title || this.entity.label);
      const values = queryFields(options);
      if (this.itemId) {
        this.setData({ loading: true });
        const row = await store.get(this.entity, this.itemId);
        Object.assign(values, row || {});
      }
      this.values = values;
      await this.buildFields();
    },
    async buildFields() {
      const inputs = this.entity.fields.filter((item) => item.inForm);
      const fields = [];
      for (const item of inputs) {
        const view = Object.assign({}, item, { value: this.values[item.name], display: "", labels: [], ids: [], selected: 0 });
        if (item.kind === "choice") {
          if (view.value === undefined && item.options.length > 0) view.value = item.options[0];
          view.ids = item.options;
          view.labels = item.options.map(statusLabel);
        }
        if (item.kind === "relation") {
          const target = store.byTable(item.target);
          const rows = target ? await store.list(target, { limit: 200 }) : [];
          view.ids = rows.map((row) => row.id);
          view.labels = rows.map((row) => row[target.titleField] || row.id);
        }
        view.selected = Math.max(view.ids.indexOf(view.value), 0);
        if (item.kind === "date" || item.kind === "dateTime") {
          view.display = view.value ? formatValue(item, view.value) : "请选择";
        }
        this.values[item.name] = view.value;
        fields.push(view);
      }
      this.setData({ fields, loading: false });
    },
    onInput(event) {
      this.values[event.currentTarget.dataset.name] = event.detail.value;
    },
    onSwitch(event) {
      this.values[event.currentTarget.dataset.name] = event.detail.value;
    },
    onPick(event) {
      const { name, index } = event.currentTarget.dataset;
      const view = this.data.fields[index];
      const selected = Number(event.detail.value);
      this.values[name] = view.ids[selected];
      this.setData({ [`fields[${index}].selected`]: selected });
    },
    onPickDate(event) {
      const { name, index } = event.currentTarget.dataset;
      this.values[name] = event.detail.value;
      this.setData({ [`fields[${index}].display`]: event.detail.value });
    },
    collect() {
      const out = {};
      this.entity.fields.filter((item) => item.inForm).forEach((item) => {
        const value = this.values[item.name];
        if (value === undefined) return;
        out[item.name] = item.kind === "boolean" ? value === true : parseInput(item, value);
      });
      return out;
    },
    validate() {
      const missing = this.entity.fields.find((item) =>
        item.inForm && item.required && !String(this.values[item.name] || "").trim());
      if (missing) return `请填写${missing.label}`;
      for (const item of this.entity.fields.filter((field) => field.inForm)) {
        const value = this.values[item.name];
        if (value !== null && value !== undefined && String(value).trim() && ["integer", "decimal", "money", "rating"].includes(item.kind)) {
          const number = Number(value);
          if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER) return `${item.label}不是有效数字`;
          try { statistics.numeric(number, item.kind === "money"); } catch (error) { return error.message; }
        }
      }
      for (const item of this.entity.derived || []) {
        for (const term of item.terms) {
          if (term.month && term.month.from && !statistics.validMonth(this.values[term.month.from])) return "预算月份必须为 YYYY-MM";
        }
      }
      return "";
    },
    async onSubmit() {
      const problem = this.validate();
      if (problem) {
        this.setData({ error: problem });
        return;
      }
      this.setData({ saving: true, error: "" });
      try {
        if (this.itemId) await store.update(this.entity, this.itemId, this.collect());
        else await store.insert(this.entity, this.collect());
        wx.showToast({ title: "已保存", icon: "success" });
        if (config.then && !this.itemId) actions.open(config.then, schema.tabPages);
        else wx.navigateBack();
      } catch (error) {
        this.setData({ error: `保存失败：${error.message}` });
      } finally {
        this.setData({ saving: false });
      }
    }
  };
}

function dashboardPage(config) {
  return {
    ...privacy,
    data: { showPrivacy: false, metrics: [], entries: config.entries || [], recent: [], recentLabel: "", loading: true, error: "", localMode: !store.isCloud() },
    onLoad() {
      setTitle(config.title);
      this.checkPrivacy();
    },
    onShow() {
      return this.load();
    },
    async load() {
      this.setData({ loading: true, error: "" });
      try {
        const scope = statistics.createScope();
        const metrics = [];
        for (const metric of config.metrics || []) {
          const value = metric.terms !== undefined
            ? statistics.format(await scope.total(metric.terms, metric.money === true), metric.money === true)
            : String((await scope.rows(store.byTable(metric.table))).length);
          metrics.push({ label: metric.label, page: metric.page || "", value });
        }
        this.recentEntity = config.recentTable ? store.byTable(config.recentTable) : null;
        const rows = this.recentEntity ? await store.list(this.recentEntity, { limit: 5 }) : [];
        this.setData({
          metrics,
          recent: await Promise.all(rows.map(async (row) => rowView(this.recentEntity, row, await scope.derived(this.recentEntity, row)))),
          recentLabel: this.recentEntity ? `最近${this.recentEntity.label}` : "",
          loading: false
        });
      } catch (error) {
        failed(this, error);
      }
    },
    onTapEntry(event) {
      const page = event.currentTarget.dataset.page;
      if (page) actions.open(page, schema.tabPages);
    },
    onTapRecent(event) {
      wx.navigateTo({ url: detailUrl(this.recentEntity, event.currentTarget.dataset.id) });
    }
  };
}

function checkoutPage(config) {
  return {
    data: {
      rows: [], subtotal: "0.00", discount: "", total: "0.00", address: "", needsAddress: Boolean(config.addressField),
      hasCoupons: Boolean(config.coupon), couponLabels: [], couponIndex: 0, loading: true, saving: false, error: ""
    },
    onLoad() {
      this.cart = schema.entities[config.cart];
      this.order = schema.entities[config.order];
      this.couponConfig = config.coupon || null;
      this.couponEntity = config.coupon ? store.byTable(config.coupon.table) : null;
      this.eligible = [];
      this.couponIndex = 0;
      setTitle(config.title);
    },
    onShow() {
      return this.load();
    },
    /** 金额按分算，避免 19.9 × 2 这种浮点误差 */
    subtotalCents() {
      return this.rawRows.reduce((total, row) =>
        total + Math.round(coupons.cents(row[config.priceField]) * (Number(row[config.quantityField]) || 1)), 0);
    },
    discountCents() {
      const coupon = this.couponIndex > 0 ? this.eligible[this.couponIndex - 1] : null;
      if (!coupon) return 0;
      return Math.min(coupons.cents(coupon[this.couponConfig.discountField]), this.subtotalCents());
    },
    async load() {
      try {
        this.rawRows = await store.list(this.cart, { limit: 200 });
        this.eligible = [];
        if (this.couponEntity) {
          // 券和订单都读全量，判断哪张已经用过
          const scope = statistics.createScope();
          this.eligible = coupons.eligible(this.couponConfig, await scope.rows(this.couponEntity), await scope.rows(this.order), {
            subtotal: this.subtotalCents(),
            statusField: config.statusField,
            userId: store.isCloud() ? store.currentUserId() : ""
          });
        }
        // 第 0 项是不使用，默认用抵扣最多的那张
        this.couponIndex = this.eligible.length > 0 ? 1 : 0;
        this.render();
      } catch (error) {
        failed(this, error);
      }
    },
    render() {
      const subtotal = this.subtotalCents();
      const discount = this.discountCents();
      this.setData({
        rows: this.rawRows.map((row) => Object.assign(rowView(this.cart, row), { quantity: row[config.quantityField] || 1 })),
        subtotal: coupons.centsText(subtotal),
        discount: discount > 0 ? coupons.centsText(discount) : "",
        total: coupons.centsText(subtotal - discount),
        couponLabels: this.couponEntity
          ? ["不使用优惠券"].concat(this.eligible.map((row) => coupons.label(this.couponConfig, this.couponEntity.titleField, row)))
          : [],
        couponIndex: this.couponIndex,
        loading: false
      });
    },
    onPickCoupon(event) {
      const index = Number(event.detail.value) || 0;
      this.couponIndex = index >= 0 && index <= this.eligible.length ? index : 0;
      this.render();
    },
    onAddressInput(event) {
      this.setData({ address: event.detail.value });
    },
    async onSubmit() {
      if (config.addressField && !this.data.address.trim()) {
        this.setData({ error: "请填写收货地址" });
        return;
      }
      this.setData({ saving: true, error: "" });
      try {
        const subtotal = this.subtotalCents();
        const discount = this.discountCents();
        const values = { [config.totalField]: (subtotal - discount) / 100 };
        if (config.statusField) values[config.statusField] = "unpaid";
        if (config.addressField) values[config.addressField] = this.data.address.trim();
        const coupon = this.couponIndex > 0 ? this.eligible[this.couponIndex - 1] : null;
        if (coupon) {
          values[this.couponConfig.orderCouponField] = coupon.id;
          values[this.couponConfig.orderDiscountField] = discount / 100;
        }
        await store.insert(this.order, values);
        for (const row of this.rawRows) await store.remove(this.cart, row.id);
        wx.showToast({ title: "订单已提交", icon: "success" });
        if (config.ordersPage) replacePage(config.ordersPage);
        else wx.navigateBack();
      } catch (error) {
        this.setData({ error: `提交失败：${error.message}` });
      } finally {
        this.setData({ saving: false });
      }
    }
  };
}

/** 天气：城市来自城市表（当前城市优先），数据走 Open-Meteo 真实接口 */
function weatherPage(config) {
  return {
    ...privacy,
    data: { showPrivacy: false, cities: [], cityIndex: 0, forecast: null, loading: true, error: "" },
    onLoad() {
      this.entity = schema.entities[config.entity];
      setTitle(config.title);
      this.checkPrivacy();
    },
    onShow() {
      return this.load();
    },
    async load() {
      this.setData({ loading: true, error: "" });
      try {
        const rows = (await store.list(this.entity, { limit: 50, orderBy: "name", ascending: true }))
          .filter((row) => row.latitude !== null && row.latitude !== undefined && row.latitude !== ""
            && Number.isFinite(Number(row.latitude)) && Number.isFinite(Number(row.longitude)));
        if (rows.length === 0) {
          this.setData({ cities: [], forecast: null, loading: false, error: "还没有城市，先在城市页添加一个" });
          return;
        }
        const current = rows.findIndex((row) => row.is_current === true || row.is_current === "true");
        const index = this.picked !== undefined && this.picked < rows.length ? this.picked : Math.max(current, 0);
        const forecast = await weather.fetchForecast(Number(rows[index].latitude), Number(rows[index].longitude));
        this.setData({ cities: rows.map((row) => row.name || "未命名城市"), cityIndex: index, forecast, loading: false });
      } catch (error) {
        failed(this, error);
      }
    },
    onPickCity(event) {
      this.picked = Number(event.detail.value) || 0;
      return this.load();
    }
  };
}

/** tabBar 页面不能 redirectTo */
function replacePage(page) {
  if (schema.tabPages.includes(page)) wx.switchTab({ url: `/${page}` });
  else wx.redirectTo({ url: `/${page}` });
}

/** 没有购物车的 App：输入金额直接下单 */
function amountPaymentPage(config) {
  return {
    data: { amount: "", saving: false, error: "" },
    onLoad() {
      this.order = schema.entities[config.order];
      setTitle(config.title);
    },
    onAmountInput(event) {
      this.setData({ amount: event.detail.value });
    },
    async onSubmit() {
      const amount = Number(this.data.amount);
      if (!Number.isFinite(amount) || !(amount > 0)) {
        this.setData({ error: "请输入有效金额" });
        return;
      }
      this.setData({ saving: true, error: "" });
      try {
        const values = { [config.amountField]: amount };
        if (config.statusField) values[config.statusField] = "unpaid";
        await store.insert(this.order, values);
        wx.showToast({ title: "订单已创建", icon: "success" });
        if (config.ordersPage) replacePage(config.ordersPage);
        else this.setData({ amount: "" });
      } catch (error) {
        this.setData({ error: `创建失败：${error.message}` });
      } finally {
        this.setData({ saving: false });
      }
    }
  };
}

/** 报表、日历、看板在小程序里都按分组列表展示 */
function groupedPage(config) {
  return {
    data: { groups: [], loading: true, error: "", localMode: !store.isCloud() },
    onLoad() {
      this.entity = schema.entities[config.entity];
      setTitle(config.title);
    },
    onShow() {
      return this.load();
    },
    async load() {
      this.setData({ loading: true, error: "" });
      try {
        const scope = statistics.createScope();
        const rows = (await scope.rows(this.entity)).slice();
        // 组内排序，比如课表按上课时间
        if (config.orderBy) {
          rows.sort((a, b) => {
            const left = a[config.orderBy];
            const right = b[config.orderBy];
            const order = typeof left === "number" && typeof right === "number"
              ? left - right
              : String(left === undefined || left === null ? "" : left).localeCompare(String(right === undefined || right === null ? "" : right));
            return config.ascending ? order : -order;
          });
        }
        const groups = new Map();
        const chart = config.chart;
        const groupField = chart ? chart.groupBy : config.groupField;
        const valueField = chart ? chart.sum : config.valueField;
        const money = chart && chart.money === true;
        for (const row of rows) {
          const raw = row[groupField];
          const group = config.byDay && raw ? String(raw).slice(0, 10) : statusLabel(raw || "未分类");
          const split = chart && chart.splitBy ? statusLabel(row[chart.splitBy] || "未分类") : "";
          const id = JSON.stringify([chart && chart.splitBy ? row[chart.splitBy] : null, config.byDay ? group : raw]);
          if (!groups.has(id)) groups.set(id, { key: split ? `${split} · ${group}` : group, raw: raw === undefined || raw === null ? "" : String(raw), total: 0, rows: [] });
          const item = groups.get(id);
          item.total = statistics.add(item.total, valueField ? statistics.numeric(row[valueField], money) : 1, money);
          item.rows.push(rowView(this.entity, row, await scope.derived(this.entity, row)));
        }
        // 看板列按选项顺序（周一到周日、待处理到已完成），其余按名字
        const columns = config.columns || [];
        const rank = (group) => {
          const index = columns.indexOf(group.raw);
          return index < 0 ? columns.length : index;
        };
        const list = [...groups.values()].sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key)).map((group) =>
          Object.assign(group, { total: money ? statistics.format(group.total, true) : group.total.toFixed(valueField ? 2 : 0) }));
        this.setData({ groups: list, loading: false });
      } catch (error) {
        failed(this, error);
      }
    },
    onTapRow(event) {
      wx.navigateTo({ url: detailUrl(this.entity, event.currentTarget.dataset.id) });
    }
  };
}

const SWIPE_DECK = 20;
const SWIPE_PAGE = 50;
/** 滑过这个距离（px）就算做了决定 */
const SWIPE_THRESHOLD = 80;

/** 卡片上显示的内容：标题、图片、介绍和一排小标签（年龄、所在地、已认证…） */
function swipeCard(entity, row, facts) {
  const fact = (name) => {
    const item = field(entity, name);
    const value = row[name];
    if (!item || value === undefined || value === null || value === "") return "";
    if (item.kind === "boolean") return value === true || value === "true" ? item.label : "";
    if (name === "age") return `${value}岁`;
    return formatValue(item, value);
  };
  return {
    id: row.id,
    title: row[entity.titleField] || "未命名",
    image: firstImage(entity, row),
    text: entity.subtitleField && row[entity.subtitleField] ? String(row[entity.subtitleField]) : "",
    facts: facts.map(fact).filter(Boolean)
  };
}

// 滑动卡片：一次看一张，右滑或点 ♥ 执行右滑动作，左滑或点 ✕ 执行左滑动作；
// 当前用户在 without 里记下过的对象和自己不再出现，比如交友发现页不再出现喜欢过、跳过的人
function swipePage(config) {
  return {
    ...privacy,
    data: { showPrivacy: false, card: null, next: null, loading: true, error: "", localMode: !store.isCloud(), label: "", filters: [], filterValues: {}, dx: 0, dragging: false, hint: "", rightLabel: "", leftLabel: "" },
    onLoad(options) {
      this.entity = entityOf(config, options);
      this.cards = [];
      this.busy = false;
      this.filterValues = {};
      const rightLabel = config.right ? config.right.label : "喜欢";
      const leftLabel = config.left ? config.left.label : "跳过";
      this.setData({
        label: this.entity.label,
        rightLabel,
        leftLabel,
        hint: `右滑${rightLabel}，左滑${leftLabel}`,
        filters: (config.filters || [])
          .map((name) => field(this.entity, name))
          .filter((item) => item && Array.isArray(item.options) && item.options.length > 0)
          .map((item) => ({ name: item.name, options: item.options.map((value) => ({ value, label: statusLabel(value) })) }))
      });
      setTitle(config.title || this.entity.label);
      this.checkPrivacy();
    },
    onShow() {
      return this.load();
    },
    /** 当前用户在 without 每张表里记下的取值：本表字段 → 不再出现的值 */
    async excluded(scope, me) {
      const excluded = {};
      for (const item of config.without || []) {
        const source = store.byTable(item.table);
        if (!source) continue;
        const values = excluded[item.field] || (excluded[item.field] = new Set());
        for (const row of await scope.rows(source)) {
          if (me && String(row[source.ownerField]) !== String(me)) continue;
          const value = row[item.value];
          if (value !== undefined && value !== null && value !== "") values.add(String(value));
        }
      }
      return excluded;
    },
    async load() {
      this.setData({ loading: true, error: "" });
      try {
        const me = store.isCloud() ? store.currentUserId() : null;
        const excluded = await this.excluded(statistics.createScope(), me);
        const cards = [];
        // 一页页往下取，攒够一叠或者取完为止
        for (let offset = 0; cards.length < SWIPE_DECK; offset += SWIPE_PAGE) {
          const page = await store.list(this.entity, { where: Object.assign({}, this.filterValues), limit: SWIPE_PAGE, offset });
          for (const row of page) {
            if (me && String(row[this.entity.ownerField]) === String(me)) continue;
            if (!Object.keys(excluded).some((name) => excluded[name].has(String(row[name])))) cards.push(row);
          }
          if (page.length < SWIPE_PAGE) break;
        }
        this.cards = cards;
        this.showTop();
        this.setData({ loading: false });
      } catch (error) {
        failed(this, error);
      }
    },
    /** 最上面两张放进页面数据 */
    showTop() {
      const facts = config.facts || [];
      const view = (row) => (row ? swipeCard(this.entity, row, facts) : null);
      this.setData({ card: view(this.cards[0]), next: view(this.cards[1]), dx: 0, dragging: false });
    },
    onTouchStart(event) {
      if (this.busy) return;
      this.startX = event.touches[0].clientX;
      this.setData({ dragging: true });
    },
    onTouchMove(event) {
      if (this.busy || this.startX === undefined) return;
      this.setData({ dx: event.touches[0].clientX - this.startX });
    },
    onTouchEnd() {
      if (this.busy || this.startX === undefined) return undefined;
      this.startX = undefined;
      const dx = this.data.dx;
      if (dx > SWIPE_THRESHOLD) return this.decide(true);
      if (dx < -SWIPE_THRESHOLD) return this.decide(false);
      this.setData({ dx: 0, dragging: false });
      return undefined;
    },
    onTapRight() {
      return this.decide(true);
    },
    onTapLeft() {
      return this.decide(false);
    },
    onTapCard() {
      // 拖动结束时也会触发点击，滑过一点就不算点
      if (this.busy || Math.abs(this.data.dx) > 8 || !this.cards[0]) return;
      wx.navigateTo({ url: detailUrl(this.entity, this.cards[0].id) });
    },
    /** right 为 true 是右滑动作；动作失败时卡片回到原位 */
    async decide(right) {
      if (this.busy || this.cards.length === 0) return;
      this.busy = true;
      const row = this.cards[0];
      this.setData({ dragging: false, dx: right ? 750 : -750 });
      const action = right ? config.right : config.left;
      const done = action ? await actions.run(action, this.entity, row, schema.tabPages, true) : true;
      this.busy = false;
      if (done) {
        this.cards = this.cards.slice(1);
        if (action && action.message) this.setData({ hint: action.message });
      }
      if (this.cards.length === 0) {
        await this.load();
        return;
      }
      this.showTop();
    },
    onTapFilter(event) {
      const { name, value } = event.currentTarget.dataset;
      if (this.filterValues[name] === value) delete this.filterValues[name];
      else this.filterValues[name] = value;
      this.setData({ filterValues: Object.assign({}, this.filterValues) });
      return this.load();
    }
  };
}

const CHAT_POLL_MS = 4000;

function chatRoomsPage(config) {
  const base = listPage(Object.assign({}, config, { entity: "chat_room" }));
  return Object.assign({}, base, {
    data: Object.assign({}, base.data, { canJoin: store.isCloud() }),
    onTapRow(event) {
      const { id } = event.currentTarget.dataset;
      const row = this.rawRows.find((item) => String(item.id) === String(id));
      const name = encodeURIComponent(row ? row.name : "");
      wx.navigateTo({ url: `/pages/entity-chat/entity-chat?id=${id}&name=${name}` });
    },
    onTapJoin() {
      wx.showModal({
        title: "加入聊天",
        editable: true,
        placeholderText: "输入邀请码",
        success: async (res) => {
          const code = String(res.content || "").trim();
          if (!res.confirm || !code) return;
          try {
            await store.joinChatRoom(code);
            await this.load();
          } catch (error) {
            wx.showToast({ title: "邀请码不对，或者网络有问题", icon: "none" });
          }
        }
      });
    }
  });
}

/** 小程序没有 Realtime SDK，云端用轮询取新消息 */
function chatRoomPage() {
  return {
    data: { messages: [], draft: "", loading: true, error: "", sending: false, inviteCode: "", bottom: "", localMode: !store.isCloud() },
    onLoad(options) {
      this.entity = schema.entities.chat_message;
      this.room = schema.entities.chat_room;
      this.roomId = options.id;
      setTitle(decodeURIComponent(options.name || "") || this.room.label);
    },
    onShow() {
      this.stopPolling();
      if (store.isCloud()) {
        this.timer = setInterval(() => this.load(), CHAT_POLL_MS);
        store.get(this.room, this.roomId).then((row) => {
          if (row) this.setData({ inviteCode: row.invite_code || "" });
        });
      }
      return this.load();
    },
    onHide() {
      this.stopPolling();
    },
    onUnload() {
      this.stopPolling();
    },
    stopPolling() {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
    },
    async load() {
      try {
        const rows = await store.list(this.entity, { where: { room_id: this.roomId }, ascending: true, limit: 200 });
        const me = store.currentUserId();
        const names = await nicknames.lookup(rows.map((row) => row.user_id));
        const messages = rows.map((row) => {
          const sender = String(row.user_id || "");
          return {
            id: row.id,
            content: row.content,
            mine: !store.isCloud() || sender === me,
            sender: names[sender] || nicknames.display(sender)
          };
        });
        this.setData({ messages, loading: false, error: "", bottom: messages.length > 0 ? `m${messages.length - 1}` : "" });
      } catch (error) {
        failed(this, error);
      }
    },
    onDraft(event) {
      this.setData({ draft: event.detail.value });
    },
    async onSend() {
      const content = this.data.draft.trim();
      if (!content || this.data.sending) return;
      this.setData({ sending: true });
      try {
        await store.insert(this.entity, { room_id: this.roomId, content });
        // 云端由数据库触发器更新，普通成员没有改聊天室的权限
        if (!store.isCloud()) await store.update(this.room, this.roomId, { last_message: content });
        this.setData({ draft: "" });
        await this.load();
      } catch (error) {
        wx.showToast({ title: "发送失败", icon: "none" });
      } finally {
        this.setData({ sending: false });
      }
    },
    onTapInvite() {
      wx.setClipboardData({ data: this.data.inviteCode });
    }
  };
}

function adminPage() {
  return {
    data: {
      loading: true,
      isAdmin: false,
      localMode: !store.isCloud(),
      accountId: "",
      entities: [],
      selectedIndex: 0,
      search: "",
      rows: [],
      error: ""
    },
    onLoad() {
      setTitle("运营管理后台");
      const entities = Object.keys(schema.entities || {})
        .map((key) => schema.entities[key])
        .filter((item) => item && item.catalog === true);
      this.catalogEntities = entities;
      this.setData({
        entities: entities.map((item) => ({ table: item.table, label: item.label }))
      });
    },
    onShow() {
      return this.load();
    },
    currentEntity() {
      const list = this.catalogEntities || [];
      return list[this.data.selectedIndex] || null;
    },
    async load() {
      this.setData({ loading: true, error: "" });
      try {
        const isAdmin = await store.isAppAdmin();
        if (!isAdmin) {
          this.setData({
            loading: false,
            isAdmin: false,
            accountId: store.isCloud() ? store.currentUserId() : ""
          });
          return;
        }
        const entity = this.currentEntity();
        if (!entity) {
          this.setData({ loading: false, isAdmin: true, rows: [] });
          return;
        }
        const raw = await store.list(entity, {
          search: this.data.search,
          includeInactive: true,
          limit: 100
        });
        const rows = raw.map((row) => ({
          id: row.id,
          title: row[entity.titleField] || "未命名",
          subtitle: entity.subtitleField ? String(row[entity.subtitleField] || "") : "",
          active: row.is_active !== false
        }));
        this.setData({ loading: false, isAdmin: true, rows });
      } catch (error) {
        failed(this, error);
      }
    },
    onSelectEntity(event) {
      const index = Number(event.currentTarget.dataset.index) || 0;
      if (index === this.data.selectedIndex) return;
      this.setData({ selectedIndex: index, search: "" });
      return this.load();
    },
    onSearchInput(event) {
      this.setData({ search: event.detail.value });
      return this.load();
    },
    onTapAdd() {
      const entity = this.currentEntity();
      if (!entity) return;
      wx.navigateTo({ url: formUrl(entity, {}) });
    },
    onTapEdit(event) {
      const entity = this.currentEntity();
      if (!entity) return;
      wx.navigateTo({ url: formUrl(entity, { id: event.currentTarget.dataset.id }) });
    },
    async onTapToggleActive(event) {
      const entity = this.currentEntity();
      if (!entity) return;
      const { id, active } = event.currentTarget.dataset;
      const nextActive = Number(active) === 0;
      await store.update(entity, id, { is_active: nextActive });
      wx.showToast({ title: nextActive ? "已上架" : "已下架", icon: "success" });
      await this.load();
    },
    onTapDelete(event) {
      const entity = this.currentEntity();
      if (!entity) return;
      const id = event.currentTarget.dataset.id;
      wx.showModal({
        title: `删除${entity.label}`,
        content: "删除后无法恢复，确定删除吗？",
        success: async (res) => {
          if (!res.confirm) return;
          await store.remove(entity, id);
          wx.showToast({ title: "已删除", icon: "success" });
          await this.load();
        }
      });
    }
  };
}

module.exports = {
  listPage, detailPage, formPage, dashboardPage, checkoutPage, amountPaymentPage, groupedPage, swipePage,
  chatRoomsPage, chatRoomPage, weatherPage, adminPage, firstImage
};
