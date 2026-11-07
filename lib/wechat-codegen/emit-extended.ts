/** 没有走实体运行时的两种特殊页：引导页和点击小游戏 */

// ─── Onboarding (引导页) ─────────────────────────────

export function emitWechatOnboardingWxml(): string {
  return '<swiper class="onboard-swiper" indicator-dots="{{true}}" indicator-color="#ddd" indicator-active-color="#0D9488"><swiper-item><view class="onboard-page"><view class="onboard-icon">🚀</view><text class="onboard-title">欢迎使用</text><text class="onboard-desc">快速上手，体验流畅的操作流程</text></view></swiper-item><swiper-item><view class="onboard-page"><view class="onboard-icon">☁️</view><text class="onboard-title">数据同步</text><text class="onboard-desc">安全存储，随时随地访问</text></view></swiper-item><swiper-item><view class="onboard-page"><view class="onboard-icon">🛡️</view><text class="onboard-title">隐私安全</text><text class="onboard-desc">加密保护你的数据</text><view class="onboard-btn" bindtap="onFinish"><text>开始使用</text></view></view></swiper-item></swiper>';
}

export function emitWechatOnboardingJs(): string {
  return 'Page({onFinish(){wx.setStorageSync("onboarding_done",true);wx.switchTab({url:"/pages/index/index"})}});';
}

// ─── 补充 WXSS ───────────────────────────────────────

export function emitWechatChartOnboardingWxss(): string {
  return '.chart-tabs{display:flex;padding:0 24rpx;gap:16rpx}.chart-tab{padding:8rpx 24rpx;border-radius:20rpx;font-size:26rpx;background:#F3F4F6}.chart-tab.active{background:#0D9488;color:#fff}.chart-container{padding:16rpx}.chart-canvas{width:100%;height:500rpx}.onboard-swiper{width:100%;height:100vh}.onboard-page{display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;padding:60rpx}.onboard-icon{font-size:120rpx;margin-bottom:40rpx}.onboard-title{font-size:40rpx;font-weight:700;margin-bottom:16rpx}.onboard-desc{font-size:28rpx;color:#9CA3AF;text-align:center}.onboard-btn{margin-top:60rpx;background:#0D9488;color:#fff;border-radius:40rpx;padding:20rpx 80rpx;font-size:30rpx}';
}

// ─── Game (点击小游戏) ──────────────────────────────

export function emitWechatGameWxml(): string {
  return '<view class="page"><privacy-popup show="{{showPrivacy}}" bind:accept="onPrivacyAccept"/><view class="game-container"><text class="game-title">点击挑战</text><text class="game-score">得分: {{score}}</text><text class="game-timer">剩余: {{timeLeft}}s</text><view class="game-area" bindtap="onTap"><text class="game-target" style="left: {{targetX}}px; top: {{targetY}}px">🎯</text></view><button class="game-start-btn" bindtap="onStart" wx:if="{{!playing}}">开始游戏</button></view></view>';
}

export function emitWechatGameJs(): string {
  return 'const { gameService } = require("../../services/industry");\nPage({data:{showPrivacy:false,score:0,timeLeft:10,playing:false,targetX:150,targetY:200},onShow(){const a=getApp();this.setData({showPrivacy:!a.globalData.privacyAccepted})},onPrivacyAccept(){const a=getApp();a.globalData.privacyAccepted=true;wx.setStorageSync("privacy_accepted",true);this.setData({showPrivacy:false})},onStart(){this.setData({score:0,timeLeft:10,playing:true});this.moveTarget();this._timer=setInterval(()=>{const t=this.data.timeLeft-1;if(t<=0){this.endGame();return}this.setData({timeLeft:t})},1000)},onTap(){if(!this.data.playing)return;this.setData({score:this.data.score+1});this.moveTarget()},moveTarget(){const w=wx.getSystemInfoSync().windowWidth-60;const h=400;this.setData({targetX:Math.random()*w,targetY:Math.random()*h})},async endGame(){clearInterval(this._timer);this.setData({playing:false});try{if(this.data.score>0)await gameService.create({user_id:getApp().globalData.userId,score:this.data.score})}catch(e){};wx.showModal({title:"游戏结束",content:"得分: "+this.data.score,showCancel:false})}});';
}

// ─── Game/Payment WXSS ────────────────────────────

export function emitWechatGamePaymentWxss(): string {
  return '.game-container{display:flex;flex-direction:column;align-items:center;padding:40rpx}.game-title{font-size:40rpx;font-weight:700}.game-score{font-size:56rpx;font-weight:700;color:#0D9488;margin:20rpx 0}.game-timer{font-size:24rpx;color:#9CA3AF}.game-area{width:100%;height:500rpx;background:#F0FDFA;border-radius:16rpx;margin-top:20rpx;position:relative;overflow:hidden}.game-target{position:absolute;font-size:48rpx;transition:all 0.1s}.game-start-btn{margin-top:32rpx;width:200rpx;background:#0D9488;color:#fff;border-radius:40rpx}.payment-card{padding:40rpx}.payment-title{font-size:40rpx;font-weight:700;margin-bottom:40rpx}.payment-field{margin-bottom:32rpx}.payment-label{font-size:24rpx;color:#6B7280;margin-bottom:8rpx;display:block}.payment-input{font-size:48rpx;font-weight:700;border-bottom:2rpx solid #E5E7EB;padding:12rpx 0}.method-list{display:flex;gap:16rpx;margin-top:12rpx}.method-item{padding:16rpx 24rpx;border:2rpx solid #E5E7EB;border-radius:12rpx;text-align:center;font-size:24rpx}.method-item.active{border-color:#0D9488;background:#F0FDFA}.method-icon{font-size:36rpx;display:block;margin-bottom:4rpx}.payment-btn{width:100%;background:#0D9488;color:#fff;border-radius:12rpx;padding:24rpx;font-size:32rpx;margin-top:40rpx}.payment-btn[disabled]{opacity:0.5}';
}
