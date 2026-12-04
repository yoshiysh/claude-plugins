// 画像の保存。保存先の URL を発行し、業務側は URL だけを扱う。
export class ImageStorage {
  private readonly objects = new Map<string, string>();
  private sequence = 0;

  save(fileName: string, contentType: string): string {
    this.sequence += 1;
    const key = 'img-' + String(this.sequence).padStart(8, '0') + '-' + fileName;
    this.objects.set(key, contentType);
    return this.urlOf(key);
  }

  urlOf(key: string): string {
    return 'https://storage.example.invalid/' + key;
  }

  exists(key: string): boolean {
    return this.objects.has(key);
  }
}
