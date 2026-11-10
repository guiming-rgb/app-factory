import http from '@ohos.net.http'
import { EntityRegistry } from './EntitySchema'
import { EntityStore, ListQuery } from './EntityStore'
import { text } from './EntityFormat'

/**
 * 天气：Open-Meteo 免费接口，不要 key。和 Flutter、小程序用同一个数据源、同一套天气文字。
 * 城市来自城市表（当前城市优先），可以切换。
 */
const LABELS: Map<number, string> = new Map<number, string>([
  [0, '晴天'], [1, '大部晴'], [2, '局部多云'], [3, '多云'], [45, '雾'], [48, '雾凇'],
  [51, '小毛毛雨'], [53, '中毛毛雨'], [55, '大毛毛雨'], [56, '冻毛毛雨'], [57, '冻毛毛雨'],
  [61, '小雨'], [63, '中雨'], [65, '大雨'], [66, '冻雨'], [67, '冻雨'],
  [71, '小雪'], [73, '中雪'], [75, '大雪'], [77, '雪粒'],
  [80, '小阵雨'], [81, '中阵雨'], [82, '大阵雨'], [85, '小阵雪'], [86, '大阵雪'],
  [95, '雷暴'], [96, '雷暴伴小冰雹'], [99, '雷暴伴大冰雹']
])
const WEEKDAYS: string[] = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const MUTED: string = '#6b7280'

export class WeatherHour {
  time: string = ''
  temp: string = ''
  rain: string = ''
  label: string = ''
}

export class WeatherDay {
  date: string = ''
  weekday: string = ''
  max: string = ''
  min: string = ''
  label: string = ''
}

export class WeatherForecast {
  temp: string = ''
  feels: string = ''
  humidity: string = ''
  wind: string = ''
  label: string = ''
  hours: WeatherHour[] = []
  days: WeatherDay[] = []
}

export function weatherLabel(code: number): string {
  return LABELS.get(code) ?? '未知'
}

function rounded(value: Object | undefined): string {
  if (value === undefined || value === null) return '—'
  const number = Number(value)
  return Number.isFinite(number) ? `${Math.round(number)}` : '—'
}

function listOf(source: Record<string, Object>, key: string): Object[] {
  const value: Object | undefined = source[key]
  return Array.isArray(value) ? value as Object[] : []
}

export function forecastUrl(latitude: number, longitude: number): string {
  return `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}` +
    '&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code' +
    '&hourly=temperature_2m,precipitation_probability,weather_code' +
    '&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_sum' +
    '&timezone=auto&forecast_days=7'
}

/** 接口时间是城市当地时间（timezone=auto），从当前整点起取 24 小时 */
export function parseForecast(raw: string): WeatherForecast {
  const data = JSON.parse(raw) as Record<string, Object>
  const current: Object | undefined = data['current']
  const hourly: Object | undefined = data['hourly']
  const daily: Object | undefined = data['daily']
  if (current === undefined || hourly === undefined || daily === undefined) throw new Error('天气数据格式不对')
  const now = current as Record<string, Object>
  const hours = hourly as Record<string, Object>
  const days = daily as Record<string, Object>
  const result = new WeatherForecast()
  result.temp = rounded(now['temperature_2m'])
  result.feels = rounded(now['apparent_temperature'])
  result.humidity = rounded(now['relative_humidity_2m'])
  result.wind = rounded(now['wind_speed_10m'])
  result.label = weatherLabel(Number(now['weather_code']))
  const nowHour = String(now['time'] ?? '').substring(0, 13)
  const times = listOf(hours, 'time')
  const temps = listOf(hours, 'temperature_2m')
  const rains = listOf(hours, 'precipitation_probability')
  const codes = listOf(hours, 'weather_code')
  let start = times.findIndex((time: Object) => String(time).substring(0, 13) >= nowHour)
  if (start < 0) start = 0
  for (let index = start; index < times.length && result.hours.length < 24; index++) {
    const hour = new WeatherHour()
    hour.time = String(times[index]).substring(11, 16)
    hour.temp = rounded(temps[index])
    hour.rain = rounded(rains[index])
    hour.label = weatherLabel(Number(codes[index]))
    result.hours.push(hour)
  }
  const dates = listOf(days, 'time')
  const maxes = listOf(days, 'temperature_2m_max')
  const mins = listOf(days, 'temperature_2m_min')
  const dayCodes = listOf(days, 'weather_code')
  dates.forEach((date: Object, index: number) => {
    const day = new WeatherDay()
    const raw = String(date)
    const parsed = new Date(`${raw}T00:00:00`)
    day.date = raw.substring(5)
    day.weekday = index === 0 ? '今天' : (Number.isFinite(parsed.getTime()) ? WEEKDAYS[parsed.getDay()] : '')
    day.max = rounded(maxes[index])
    day.min = rounded(mins[index])
    day.label = weatherLabel(Number(dayCodes[index]))
    result.days.push(day)
  })
  return result
}

async function fetchForecast(latitude: number, longitude: number): Promise<WeatherForecast> {
  const client = http.createHttp()
  try {
    const response = await client.request(forecastUrl(latitude, longitude), {
      method: http.RequestMethod.GET,
      expectDataType: http.HttpDataType.STRING
    })
    if (response.responseCode !== 200) throw new Error(`天气服务返回 ${response.responseCode}`)
    return parseForecast(response.result as string)
  } finally {
    client.destroy()
  }
}

function located(row: Record<string, Object>): boolean {
  const latitude = text(row, 'latitude')
  const longitude = text(row, 'longitude')
  return latitude.length > 0 && longitude.length > 0 &&
    Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude))
}

@Component
export struct WeatherView {
  cityTable: string = ''
  @Prop @Watch('load') refreshKey: number = 0
  @State cities: Array<Record<string, Object>> = []
  @State cityIndex: number = 0
  @State forecast: WeatherForecast = new WeatherForecast()
  @State ready: boolean = false
  @State loading: boolean = true
  @State errorText: string = ''
  private picked: number = -1

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    this.loading = true
    this.errorText = ''
    try {
      const entity = EntityRegistry.byTable(this.cityTable)
      if (entity === undefined) throw new Error('找不到城市表')
      const query = new ListQuery()
      query.orderBy = 'name'
      query.ascending = true
      query.limit = 50
      const rows = (await EntityStore.list(entity, query)).filter((row: Record<string, Object>) => located(row))
      this.cities = rows
      if (rows.length === 0) {
        this.ready = false
        this.errorText = '还没有城市，先在城市页添加一个'
        return
      }
      let index = rows.findIndex((row: Record<string, Object>) => text(row, 'is_current') === 'true')
      if (this.picked >= 0 && this.picked < rows.length) index = this.picked
      if (index < 0) index = 0
      this.cityIndex = index
      this.forecast = await fetchForecast(Number(text(rows[index], 'latitude')), Number(text(rows[index], 'longitude')))
      this.ready = true
    } catch (error) {
      this.ready = false
      this.errorText = `天气加载失败：${String(error)}`
    } finally {
      this.loading = false
    }
  }

  build() {
    Scroll() {
      Column() {
        if (this.loading) {
          Text('加载中…').fontSize(14).fontColor(MUTED).margin(48)
        } else if (!this.ready) {
          Text(this.errorText).fontSize(14).fontColor(MUTED).margin(48)
        } else {
          Scroll() {
            Row() {
              ForEach(this.cities, (row: Record<string, Object>, index: number) => {
                Text(text(row, 'name'))
                  .fontSize(14).padding({ left: 14, right: 14, top: 6, bottom: 6 }).margin({ right: 8 })
                  .borderRadius(16).backgroundColor(index === this.cityIndex ? '#0d9488' : '#e5e7eb')
                  .fontColor(index === this.cityIndex ? Color.White : '#111827')
                  .onClick(() => {
                    this.picked = index
                    this.load()
                  })
              }, (row: Record<string, Object>) => `${text(row, 'id')}-${this.cityIndex}`)
            }
          }.scrollable(ScrollDirection.Horizontal).width('100%')
          Column() {
            Text(`${this.forecast.temp}°`).fontSize(56).fontWeight(FontWeight.Bold).fontColor('#0f766e')
            Text(`${this.forecast.label} · 体感 ${this.forecast.feels}° · 湿度 ${this.forecast.humidity}% · 风速 ${this.forecast.wind} km/h`)
              .fontSize(13).fontColor(MUTED)
          }.width('100%').padding(20).margin({ top: 12, bottom: 12 }).borderRadius(12).backgroundColor('#ccfbf1')
            .alignItems(HorizontalAlign.Start)
          Text('逐小时').fontSize(15).fontWeight(FontWeight.Medium).width('100%').margin({ bottom: 8 })
          Scroll() {
            Row() {
              ForEach(this.forecast.hours, (hour: WeatherHour) => {
                Column() {
                  Text(hour.time).fontSize(12)
                  Text(hour.label).fontSize(12).margin({ top: 4 })
                  Text(`${hour.temp}°`).fontSize(15).fontWeight(FontWeight.Medium).margin({ top: 4 })
                  Text(`降水 ${hour.rain}%`).fontSize(11).fontColor(MUTED).margin({ top: 4 })
                }.width(72).padding(8).margin({ right: 8 }).borderRadius(8).backgroundColor(Color.White)
              }, (hour: WeatherHour) => hour.time)
            }
          }.scrollable(ScrollDirection.Horizontal).width('100%')
          Text('未来 7 天').fontSize(15).fontWeight(FontWeight.Medium).width('100%').margin({ top: 16, bottom: 8 })
          ForEach(this.forecast.days, (day: WeatherDay) => {
            Row() {
              Text(`${day.weekday} ${day.date}`).fontSize(14).layoutWeight(1)
              Text(`${day.label} ${day.min}° ~ ${day.max}°`).fontSize(14)
            }.width('100%').padding({ top: 10, bottom: 10 })
          }, (day: WeatherDay) => day.date)
          Text('数据来自 Open-Meteo').fontSize(11).fontColor(MUTED).margin({ top: 12 })
        }
      }.padding(16).width('100%')
    }.width('100%').height('100%')
  }
}
