import { promptAction } from '@kit.ArkUI'
import { ListQuery, EntityStore } from './EntityStore'
import { openRoute } from './EntityActions'
import { text } from './EntityFormat'
import { LocalModeBanner, MUTED, requireEntity } from './EntityViews'
import { Nicknames } from './Nicknames'

const CHAT_POLL_MS: number = 4000

@Component
export struct ChatRoomsView {
  @Prop @Watch('load') refreshKey: number = 0
  @State rows: Array<Record<string, Object>> = []
  @State draft: string = ''
  @State loading: boolean = true
  @State errorText: string = ''

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    this.loading = true
    this.errorText = ''
    try {
      const query = new ListQuery()
      query.orderBy = 'updated_at'
      query.limit = 50
      this.rows = await EntityStore.list(requireEntity('chat_rooms'), query)
    } catch (error) {
      this.errorText = String(error)
    } finally {
      this.loading = false
    }
  }

  async create(): Promise<void> {
    const name = this.draft.trim()
    if (name.length === 0) return
    const values: Record<string, Object> = {}
    values['name'] = name
    await EntityStore.insert(requireEntity('chat_rooms'), values)
    this.draft = ''
    await this.load()
  }

  async join(): Promise<void> {
    const code = this.draft.trim()
    if (code.length === 0) return
    try {
      await EntityStore.joinChatRoom(code)
      this.draft = ''
      await this.load()
    } catch (error) {
      promptAction.showToast({ message: '邀请码不对，或者网络有问题' })
    }
  }

  build() {
    Column() {
      LocalModeBanner()
      Row() {
        TextInput({ text: this.draft, placeholder: EntityStore.isCloud() ? '聊天名称或邀请码' : '聊天名称' })
          .layoutWeight(1)
          .onChange((value: string) => {
            this.draft = value
          })
        Button('新建').margin({ left: 8 }).onClick(() => {
          this.create()
        })
        if (EntityStore.isCloud()) {
          Button('加入').margin({ left: 8 }).onClick(() => {
            this.join()
          })
        }
      }.padding(12)
      if (this.loading) {
        LoadingProgress().width(32).height(32).margin(24)
      } else if (this.errorText.length > 0) {
        Text(this.errorText).fontSize(14).fontColor(Color.Red).margin(24)
      } else if (this.rows.length === 0) {
        Text('还没有聊天').fontSize(14).fontColor(MUTED).margin(48)
      } else {
        List() {
          ForEach(this.rows, (row: Record<string, Object>) => {
            ListItem() {
              Column() {
                Text(text(row, 'name')).fontSize(16).fontWeight(FontWeight.Medium).maxLines(1)
                Text(text(row, 'last_message')).fontSize(12).fontColor(MUTED).margin({ top: 4 }).maxLines(1)
              }
              .width('100%').alignItems(HorizontalAlign.Start)
              .padding(12).margin({ bottom: 8 }).backgroundColor(Color.White).borderRadius(12)
              .onClick(() => {
                openRoute('pages/ChatRoom?id=$id', row)
              })
            }
          }, (row: Record<string, Object>) => text(row, 'id'))
        }.layoutWeight(1).padding({ left: 12, right: 12 })
      }
    }.width('100%').height('100%').backgroundColor('#f5f5f5')
  }
}

/** 鸿蒙没有 Realtime SDK，云端用轮询取新消息 */
@Component
export struct ChatRoomView {
  roomId: string = ''
  @State messages: Array<Record<string, Object>> = []
  @State names: Record<string, string> = {}
  @State draft: string = ''
  @State inviteCode: string = ''
  @State sending: boolean = false
  @State errorText: string = ''
  private timer: number = -1
  private scroller: Scroller = new Scroller()

  aboutToAppear(): void {
    this.load()
    if (EntityStore.isCloud()) {
      this.loadInvite()
      this.timer = setInterval(() => {
        this.load()
      }, CHAT_POLL_MS)
    }
  }

  aboutToDisappear(): void {
    if (this.timer !== -1) clearInterval(this.timer)
  }

  async loadInvite(): Promise<void> {
    const room = await EntityStore.get(requireEntity('chat_rooms'), this.roomId)
    if (room !== null) this.inviteCode = text(room, 'invite_code')
  }

  async load(): Promise<void> {
    try {
      const query = new ListQuery()
      query.whereField = 'room_id'
      query.whereValue = this.roomId
      query.ascending = true
      query.limit = 200
      this.messages = await EntityStore.list(requireEntity('chat_messages'), query)
      this.names = await Nicknames.lookup(this.messages.map((row: Record<string, Object>) => text(row, 'user_id')))
      this.errorText = ''
      this.scroller.scrollEdge(Edge.Bottom)
    } catch (error) {
      this.errorText = String(error)
    }
  }

  async send(): Promise<void> {
    const content = this.draft.trim()
    if (content.length === 0 || this.sending) return
    this.sending = true
    try {
      const values: Record<string, Object> = {}
      values['room_id'] = this.roomId
      values['content'] = content
      await EntityStore.insert(requireEntity('chat_messages'), values)
      // 云端由数据库触发器更新，普通成员没有改聊天室的权限
      if (!EntityStore.isCloud()) {
        const room: Record<string, Object> = {}
        room['last_message'] = content
        await EntityStore.update(requireEntity('chat_rooms'), this.roomId, room)
      }
      this.draft = ''
      await this.load()
    } catch (error) {
      promptAction.showToast({ message: '发送失败' })
    } finally {
      this.sending = false
    }
  }

  isMine(row: Record<string, Object>): boolean {
    return !EntityStore.isCloud() || text(row, 'user_id') === EntityStore.currentUserId()
  }

  build() {
    Column() {
      LocalModeBanner()
      if (this.inviteCode.length > 0) {
        Text(`邀请码 ${this.inviteCode}`).fontSize(12).fontColor('#0f766e')
          .width('100%').padding(8).backgroundColor('#ccfbf1').copyOption(CopyOptions.LocalDevice)
      }
      if (this.errorText.length > 0) {
        Text(this.errorText).fontSize(14).fontColor(Color.Red).margin(24)
      } else if (this.messages.length === 0) {
        Text('发送第一条消息').fontSize(14).fontColor(MUTED).margin(48).layoutWeight(1)
      } else {
        List({ scroller: this.scroller }) {
          ForEach(this.messages, (row: Record<string, Object>) => {
            ListItem() {
              Column() {
                if (!this.isMine(row)) {
                  Text(this.names[text(row, 'user_id')] ?? Nicknames.display(text(row, 'user_id')))
                    .fontSize(11).fontColor(MUTED).margin({ bottom: 2 })
                }
                Text(text(row, 'content')).fontSize(15).padding(10).borderRadius(10)
                  .backgroundColor(this.isMine(row) ? '#ccfbf1' : Color.White)
              }
              .width('100%').padding({ left: 12, right: 12, top: 4, bottom: 4 })
              .alignItems(this.isMine(row) ? HorizontalAlign.End : HorizontalAlign.Start)
            }
          }, (row: Record<string, Object>) => text(row, 'id'))
        }.layoutWeight(1)
      }
      Row() {
        TextInput({ text: this.draft, placeholder: '输入消息' })
          .layoutWeight(1)
          .onChange((value: string) => {
            this.draft = value
          })
          .onSubmit(() => {
            this.send()
          })
        Button('发送').margin({ left: 8 }).enabled(!this.sending).onClick(() => {
          this.send()
        })
      }.padding(12)
    }.width('100%').height('100%').backgroundColor('#f5f5f5')
  }
}
