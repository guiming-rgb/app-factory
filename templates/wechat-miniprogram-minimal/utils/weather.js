/**
 * 天气：Open-Meteo 免费接口，不要 key。和 Flutter 的 WeatherService 用同一个数据源、同一套天气文字。
 * 小程序要在公众平台「开发管理 → 服务器域名」把 api.open-meteo.com 加进 request 合法域名。
 */
const BASE = "https://api.open-meteo.com/v1/forecast";

const LABELS = {
  0: "晴天", 1: "大部晴", 2: "局部多云", 3: "多云", 45: "雾", 48: "雾凇",
  51: "小毛毛雨", 53: "中毛毛雨", 55: "大毛毛雨", 56: "冻毛毛雨", 57: "冻毛毛雨",
  61: "小雨", 63: "中雨", 65: "大雨", 66: "冻雨", 67: "冻雨",
  71: "小雪", 73: "中雪", 75: "大雪", 77: "雪粒",
  80: "小阵雨", 81: "中阵雨", 82: "大阵雨", 85: "小阵雪", 86: "大阵雪",
  95: "雷暴", 96: "雷暴伴小冰雹", 99: "雷暴伴大冰雹"
};
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function label(code) {
  return LABELS[Number(code)] || "未知";
}

function forecastUrl(latitude, longitude) {
  return `${BASE}?latitude=${latitude}&longitude=${longitude}`
    + "&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code"
    + "&hourly=temperature_2m,precipitation_probability,weather_code"
    + "&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_sum"
    + "&timezone=auto&forecast_days=7";
}

function round(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : null;
}

function at(list, index) {
  return Array.isArray(list) && index < list.length ? list[index] : null;
}

/** 接口时间是城市当地时间（timezone=auto），从当前整点起取 24 小时 */
function parseForecast(data) {
  if (!data || !data.current || !data.hourly || !data.daily) throw new Error("天气数据格式不对");
  const current = data.current;
  const nowHour = String(current.time || "").slice(0, 13);
  const times = data.hourly.time || [];
  const start = Math.max(times.findIndex((time) => String(time).slice(0, 13) >= nowHour), 0);
  const hours = [];
  for (let index = start; index < times.length && hours.length < 24; index++) {
    hours.push({
      time: String(times[index]).slice(11, 16),
      temp: round(at(data.hourly.temperature_2m, index)),
      rain: round(at(data.hourly.precipitation_probability, index)),
      label: label(at(data.hourly.weather_code, index))
    });
  }
  const days = (data.daily.time || []).map((date, index) => {
    const parsed = new Date(`${date}T00:00:00`);
    return {
      date: String(date).slice(5),
      weekday: index === 0 ? "今天" : (Number.isNaN(parsed.getTime()) ? "" : WEEKDAYS[parsed.getDay()]),
      max: round(at(data.daily.temperature_2m_max, index)),
      min: round(at(data.daily.temperature_2m_min, index)),
      rain: at(data.daily.precipitation_sum, index),
      label: label(at(data.daily.weather_code, index))
    };
  });
  return {
    temp: round(current.temperature_2m),
    feels: round(current.apparent_temperature),
    humidity: round(current.relative_humidity_2m),
    wind: round(current.wind_speed_10m),
    label: label(current.weather_code),
    hours,
    days
  };
}

function fetchForecast(latitude, longitude) {
  return new Promise((resolve, reject) => {
    wx.request({
      url: forecastUrl(latitude, longitude),
      success: (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`天气服务返回 ${res.statusCode}`));
          return;
        }
        try {
          resolve(parseForecast(res.data));
        } catch (error) {
          reject(error);
        }
      },
      fail: () => reject(new Error("天气服务连不上，请检查网络"))
    });
  });
}

module.exports = { label, forecastUrl, parseForecast, fetchForecast };
