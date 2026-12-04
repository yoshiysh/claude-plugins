export interface Address {
  id: string;
  memberId: string;
  postalCode: string;
  prefecture: string;
  city: string;
  street: string;
  isDefault: boolean;
}

// 配送先住所の管理。複数の届け先と、既定の届け先を保持する。
export class AddressBook {
  private readonly addresses = new Map<string, Address[]>();

  add(address: Address): Address {
    const list = this.listOf(address.memberId);
    if (address.isDefault) {
      for (const other of list) other.isDefault = false;
    }
    list.push(address);
    this.addresses.set(address.memberId, list);
    return address;
  }

  listAddresses(memberId: string): Address[] {
    return [...this.listOf(memberId)];
  }

  defaultAddress(memberId: string): Address | null {
    return this.listOf(memberId).find((a) => a.isDefault) ?? this.listOf(memberId)[0] ?? null;
  }

  remove(memberId: string, addressId: string): void {
    const list = this.listOf(memberId).filter((a) => a.id !== addressId);
    this.addresses.set(memberId, list);
  }

  private listOf(memberId: string): Address[] {
    return this.addresses.get(memberId) ?? [];
  }
}
