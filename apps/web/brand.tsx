import Image from "next/image";

export default function Brand() {
  return (
    <b className="brand">
      <Image src="/yimo.png" width={46} height={46} alt="" unoptimized />
      Yimo
    </b>
  );
}
