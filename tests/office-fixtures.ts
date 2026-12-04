import { crc32, deflateRawSync } from 'node:zlib';

export function officeZip(parts: Array<[string,string|Buffer]>) {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [path, xml] of parts) {
    const name=Buffer.from(path), body=typeof xml==='string'?Buffer.from(xml):xml, data=deflateRawSync(body);
    const header=Buffer.alloc(30), directory=Buffer.alloc(46), checksum=crc32(body);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20,4); header.writeUInt16LE(8,8);
    header.writeUInt32LE(checksum,14);header.writeUInt32LE(data.length,18);header.writeUInt32LE(body.length,22);header.writeUInt16LE(name.length,26);
    directory.writeUInt32LE(0x02014b50);directory.writeUInt16LE(20,4);directory.writeUInt16LE(20,6);directory.writeUInt16LE(8,10);
    directory.writeUInt32LE(checksum,16);directory.writeUInt32LE(data.length,20);directory.writeUInt32LE(body.length,24);directory.writeUInt16LE(name.length,28);
    directory.writeUInt32LE(offset,42);
    local.push(header,name,data);central.push(directory,name);offset+=header.length+name.length+data.length;
  }
  const index=Buffer.concat(central), end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(parts.length,8);end.writeUInt16LE(parts.length,10);
  end.writeUInt32LE(index.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,index,end]);
}

const root='http://schemas.openxmlformats.org/';
const relationship=root+'officeDocument/2006/relationships';
const types='<Types xmlns="'+root+'package/2006/content-types">';
const relationships='<Relationships xmlns="'+root+'package/2006/relationships">';
const mainRelationship=(target:string)=>relationships+`<Relationship Id="main" Type="${relationship}/officeDocument" Target="${target}"/></Relationships>`;
const override=(part:string,type:string)=>`<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`;

export function wordParts(content='<w:p><w:r><w:t>Paragraph &#x4E2D; &amp; text</w:t></w:r></w:p>') : Array<[string,string|Buffer]> {
  return [
    ['[Content_Types].xml',types+override('word/document.xml','wordprocessingml.document.main')+'</Types>'],
    ['_rels/.rels',mainRelationship('word/document.xml')],
    ['word/document.xml',`<w:document xmlns:w="${root}wordprocessingml/2006/main"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Project heading</w:t></w:r></w:p>
      ${content}<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell in table</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      </w:body></w:document>`]
  ];
}

export function slideParts(external=false): Array<[string,string|Buffer]> {
  const main='ppt/presentation.xml', slide2='ppt/slides/slide2.xml', slide17='ppt/slides/slide17.xml';
  const slide=(text:string)=>`<p:sld xmlns:p="${root}presentationml/2006/main" xmlns:a="${root}drawingml/2006/main"><p:cSld><p:spTree>${text}</p:spTree></p:cSld></p:sld>`;
  return [
    ['[Content_Types].xml',types+override(main,'presentationml.presentation.main')+override(slide2,'presentationml.slide')+override(slide17,'presentationml.slide')+'</Types>'],
    ['_rels/.rels',mainRelationship(main)],
    [main,`<p:presentation xmlns:p="${root}presentationml/2006/main" xmlns:r="${relationship}"><p:sldIdLst><p:sldId id="272" r:id="r2"/><p:sldId id="256" r:id="r1"/></p:sldIdLst></p:presentation>`],
    ['ppt/_rels/presentation.xml.rels',relationships+`<Relationship Id="r1" Type="${relationship}/slide" Target="slides/slide2.xml"/>
      <Relationship Id="r2" Type="${relationship}/slide" Target="${external?'https://invalid.example/slide17.xml':'slides/slide17.xml'}" ${external?'TargetMode="External"':''}/></Relationships>`],
    [slide2,slide('')],
    [slide17,slide('<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>First in relationship order</a:t></a:r></a:p></p:txBody></p:sp>')]
  ];
}
