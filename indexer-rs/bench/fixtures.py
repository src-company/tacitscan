"""Wire examples. Numbers denote byte widths, p a compressed point, r a proof."""
G=bytes.fromhex("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")
GY=bytes.fromhex("483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8")
slot_in="32 a 32 32 p 32 32 r"
slot_out="32 a p 32"
bound="p 32 169 591"
note="field p 24"
hop="32 one w a a a a"
layouts={
  0x21:"name zero p 8 r 32 url",0x22:"32 64 one p 8 r",0x23:"32 64 one p 8 r",
  0x24:"32 32 p 8 r 64",0x25:"32 a 64 one p 8 r",0x26:"32 one 64 one p 8 r",
  0x27:"name one a a 0u 0u url",0x28:"32 32 p a 32",0x29:"32 a 32 64",
  0x2a:"32 a 32 32 p 32 32 r",0x2b:"32 a a 32 u name one one 64",0x2c:"32 32 p a 32 r",
  0x2d:"zero 32 32 a a a p 32 169 64 64 32 u 32 32",0x2e:"32 32 a a a p 32 169 p 32 169 64 32 32 r",
  0x2f:"32 32 one zero a zero a 32 32 w a a p p 32 32 zero p p 32 169 a a u 64 p 32 169 r r name",
  0x31:"32 p u a p 32 64",0x32:"32 zero a a a a a a a a zero u p p p p 32 r 64 64",
  0x33:f"two 32 32 a u p {hop} {hop} 32 u p p 32 r 64 64",
  0x34:"32 32 p 32 a a u u p r 64 64 u 32 32",0x35:"32 p a 16 u 32 32 p r 64 64 u 32 32",
  0x36:"32 32 32 a 16 32 64",0x37:"32 one 64 two p 8 p 8 r",0x38:"one 32 p a a u a 64",
  0x39:"32 32 64 one p 8 r",0x3b:"32 36 p 16 u a 32 32 32 32 a 16 64",
  0x3c:"32 one 64 one p 8 r",0x3d:"32 one 64 two p 8 p 8 r",0x3e:"32 p a u 32 64",
  0x43:"one 32 a p 32 32 a p 64",0x44:"one 32 a 32 32 p 32 32 r",
  0x45:"one 32 a 32 32 p 32 32 r p 32 32 a p 64",
  0x46:f"one {slot_in} two {slot_out} {slot_out} p 64",
  0x47:f"one two {slot_in} {slot_in} {slot_out} p 64",
  0x49:"one 32 a a 36 p p a p 32 r",0x4b:"one 32 p a 32",
  0x4f:"one 32 36 two a 32 p a 32 p zero 64 32",
  0x5b:"32 one 16 p a 32 a 64 one p r",0x5c:"32 one 16 p a a a a 32 20 one 64 one p r",
  0x60:"one 32 32 32 32 p 32 32 32 r",0x61:"one 32 32 32 32 p 32 20 32 32 r",
  0x62:"one 32 32 32 32 p 32 32 r p 32 p 64",0x63:"p 89",
  0x65:"32 32 gx gy 32",0x66:"32 u 32 32 32 32 32",0x67:"32 u a 64",0x68:"20 20 32 32 32 64",
  0x69:"32 32 20 w 32 r",0x6c:f"32 one one {note} {bound} 64 r",
  0x6d:f"32 u 36 one field one {note} zero zero r",0x6e:"one one r"
}
def encode(op,layout):
    values={"p":G,"gx":G[1:],"gy":GY,"r":b'\x01\x00\xab',"w":b'\x01\x00',"a":(3).to_bytes(8,'little'),
            "field":bytes(31)+b'\x01',"one":b'\x01',"two":b'\x02',"zero":b'\x00',"name":b'\x02XY',
            "u":(12).to_bytes(4,'little'),"0u":bytes(4),"url":b'\x02\x00ab'}
    fields=[]
    for i,x in enumerate(layout.split()):
        fields.append(bytes([(i+1)%256])*int(x) if x.isdigit() else values[x])
    return bytes([op])+b''.join(fields)
def valid_examples():
    return [encode(op,layout) for op,layout in layouts.items()]+[encode(0x2b,"32 32 32 32 32")]
