/**
 * 微信登录需要服务端用 code 换 openid，secret 不能放在小程序里。
 * 接入后端后再调用这里；默认账号体系走 Supabase（pages/login）。
 */
function requestWechatCode() {
  return new Promise((resolve, reject) => {
    wx.login({
      success(res) {
        if (res.code) resolve(res.code);
        else reject(new Error("wx.login 未返回 code"));
      },
      fail: reject
    });
  });
}

module.exports = { requestWechatCode };
