const store = require("../../utils/entity-store");
const actions = require("../../utils/entity-actions");
const schema = require("../../generated/app_schema");

store.register(schema.entities, schema.seed());

Page({
  data: {
    userLabel: store.isCloud() ? "已连接云端" : "本机用户",
    modeLabel: store.isCloud() ? "数据云端同步" : "数据只保存在这台设备",
    showLogin: store.isCloud(),
    accountId: "",
    menu: schema.menu
  },
  /** 云端账号 ID：别人给你转账、找到你都要用它；本机模式没有 */
  onShow() {
    this.setData({ accountId: store.isCloud() ? store.currentUserId() : "" });
  },
  onTapCopyId() {
    wx.setClipboardData({ data: this.data.accountId });
  },
  onTapMenu(event) {
    actions.open(event.currentTarget.dataset.page, schema.tabPages);
  },
  onTapLogin() {
    wx.navigateTo({ url: "/pages/login/login" });
  },
  onTapDeleteAll() {
    wx.showModal({
      title: "删除全部数据",
      content: "你在这个小程序里的全部数据都会被删除，无法恢复。",
      success: async (res) => {
        if (!res.confirm) return;
        try {
          await store.deleteAllMyData();
          wx.showToast({ title: "数据已删除", icon: "success" });
        } catch (error) {
          wx.showToast({ title: `删除失败：${error.message}`, icon: "none" });
        }
      }
    });
  }
});
