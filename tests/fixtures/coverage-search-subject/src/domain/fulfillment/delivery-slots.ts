export interface DeliverySlot {
  date: string;
  timeBand: 'morning' | 'afternoon' | 'evening';
  capacity: number;
  booked: number;
}

// 配送日時の枠の管理。日付と時間帯ごとの受け付け可能数を保持する。
export class DeliverySlotService {
  private readonly slots = new Map<string, DeliverySlot>();

  addSlot(slot: DeliverySlot): void {
    this.slots.set(slot.date + '/' + slot.timeBand, slot);
  }

  availableSlots(date: string): DeliverySlot[] {
    return [...this.slots.values()].filter((s) => s.date === date && s.booked < s.capacity);
  }

  book(date: string, timeBand: DeliverySlot['timeBand']): boolean {
    const slot = this.slots.get(date + '/' + timeBand);
    if (!slot || slot.booked >= slot.capacity) return false;
    slot.booked += 1;
    return true;
  }
}
