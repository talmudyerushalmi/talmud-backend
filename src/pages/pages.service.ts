import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Tractate } from './schemas/tractate.schema';
import { UpdateMishnaDto } from './dto/update-mishna.dto';
import { SetLineDto } from './dto/set-line.dto';
import { Mishna } from './schemas/mishna.schema';
import { CreateMishnaDto } from './dto/create-mishna.dto';
import * as _ from 'lodash';
import { TractateRepository } from './tractate.repository';
import { MishnaRepository } from './mishna.repository';
import { UpdateMishnaLineDto } from './dto/save-mishna-line.dto';
import { tractateSettings } from './inc/tractates.settings';
import { synopsisList } from './inc/tractates.synopsis';
import * as numeral from 'numeral';
import { MishnaLink } from './models/mishna.link.model';
import { create } from 'xmlbuilder2';
import { base64ToJson } from 'src/shared/base64ToJson';
import { Line, Synopsis, SourceType } from './models/line.model';
import { HalachaOverrideService } from './halacha-override.service';


export interface iTractate {
  title_eng: string;
  title_heb: string;
}

/** GUID is `<tractate>_<chapter>_<mishna>`. Tractate ids may contain underscores;
 *  chapter and mishna are always the last two segments. */
function tractateIdFromGuid(guid?: string): string | null {
  if (!guid) return null;
  const parts = guid.split('_');
  if (parts.length < 3) return null;
  return parts.slice(0, -2).join('_');
}
@Injectable()
export class PagesService {
  constructor(
    private tractateRepository: TractateRepository,
    private mishnaRepository: MishnaRepository,
    private halachaOverrideService: HalachaOverrideService,
    @InjectModel(Tractate.name) private tractateModel: Model<Tractate>,
    @InjectModel(Mishna.name) private mishnaModel: Model<Mishna>,
  ) {}

  private async addParallelSynopsisToMishna(mishnaData: Mishna): Promise<void> {
    // Add parallel synopsis elements to sublines that belong to parallel lines (not saved to DB)
    if (mishnaData.lines) {
      for (const line of mishnaData.lines) {
        // Only process lines that have parallels
        if (line.parallels && line.parallels.length > 0 && line.sublines) {
          
          // Process ALL parallel lines using exact subline pairs
          for (const parallel of line.parallels) {
            try {
              // Fetch the parallel line data
              const parallelLine = await this.mishnaRepository.findByLink(parallel);
              
              if (parallelLine && parallelLine.sublines && parallel.sublinePairs) {
                // Use exact subline pairs instead of similarity matching
                for (const sublinePair of parallel.sublinePairs) {
                  const sourceSubline = line.sublines[sublinePair.sourceIndex];
                  const targetSubline = parallelLine.sublines[sublinePair.targetIndex];
                  
                  // If we found the exact matching sublines, copy direct sources as parallel sources
                  if (sourceSubline && targetSubline && targetSubline.synopsis) {
                    // Find all direct sources from the matched parallel subline
                    const directSources = targetSubline.synopsis.filter(s => s.type === SourceType.DIRECT_SOURCES);
                    
                    // Convert each direct source to a parallel source and add to our subline
                    directSources.forEach(directSource => {
                      const parallelSynopsis: Synopsis = {
                        id: `parallel_${parallel.tractate}_${parallel.chapter}_${parallel.mishna}_${parallel.lineNumber}_${directSource.id}`,
                        type: SourceType.PARALLEL_SOURCE,
                        text: directSource.text, // Copy the original text from the direct source
                        code: directSource.code,
                        name: `${parallel.linkText || `${parallel.tractate} ${parallel.chapter}:${parallel.mishna} line ${parallel.lineNumber}`} - ${directSource.name}`,
                        button_code: directSource.button_code
                      };
                      sourceSubline.synopsis.push(parallelSynopsis);
                    });
                  }
                }
              }
            } catch (error) {
              console.error('Error fetching parallel line:', error);
              // If there's an error fetching the parallel line, just continue without adding synopsis
            }
          }
        }
      }
    }
  }

  /**
   * `opts.raw=true` bypasses ALL halacha-override processing — used by the admin edit
   * data path so editors always operate on the underlying source document (e.g. editing
   * ב from a unified ב-ג only sees ב's lines; editing a split ד sees the full source
   * doc, not a single part). View callers omit `raw` and keep today's override-aware
   * behavior (compose for unify/split, rewrite neighbor markers for passthrough).
   */
  async getMishna(
    tractate: string,
    chapter: string,
    mishna: string,
    opts: { part?: number; raw?: boolean } = {},
  ): Promise<Mishna | any> {
    if (opts.raw) {
      const find = await this.mishnaRepository.find(tractate, chapter, mishna);
      if (!find) {
        throw new HttpException('Not found', HttpStatus.NOT_FOUND);
      }
      // Skip nav overlay entirely; the raw doc's previous/next reflect the source
      // chain, which is what admin nav (also raw) expects.
      await this.addParallelSynopsisToMishna(find);
      return find;
    }

    // If a halacha-override exists for this chapter and involves this halacha,
    // the override service returns a composed payload (`unified` or `split`).
    const resolved = await this.halachaOverrideService.resolveMishna(
      tractate,
      chapter,
      mishna,
      opts,
    );
    if (resolved && resolved.kind === 'unified') {
      const composed = resolved.mishna;
      await this.addParallelSynopsisToMishna(composed);
      if (resolved.redirectTo) {
        composed._redirectTo = resolved.redirectTo;
      }
      return composed;
    }
    if (resolved && resolved.kind === 'split') {
      const composed = resolved.mishna;
      await this.addParallelSynopsisToMishna(composed);
      return composed;
    }

    const find = await this.mishnaRepository
      .find(tractate, chapter, mishna);
    if (!find) {
      throw new HttpException('Not found', HttpStatus.NOT_FOUND);
    } else {
      // Even when the requested Mishna is itself passthrough, its `previous`/`next` may
      // still reference a unified pair's second source. Rewrite those to the canonical
      // first-source so the FE doesn't detour through the redirect on every arrow click.
      const adjusted = await this.halachaOverrideService.applyNavOverlay(
        find,
        tractate,
        chapter,
      );
      await this.addParallelSynopsisToMishna(adjusted);
      return adjusted;
    }
  }

  async getMishnaTEI(
    tractate: string,
    chapter: string,
    mishna: string,
  ): Promise<any> {
    const m = await this.mishnaRepository.find(tractate, chapter, mishna);
    const root = create().ele('tei').att('xmls', 'http://www.tei-c.org/ns/1.0');
    root
      .ele('teiHeader')
      .ele('titleStmt')
      .ele('title')
      .txt('Talmud Yerushalmi - Digital Critical Edition')
      .up()
      .ele('respStmt')
      .ele('name')
      .txt('Prof. Menachem Katz')
      .up()
      .ele('resp')
      .txt('Editor')
      .up()
      .up()
      .ele('respStmt')
      .ele('name')
      .txt('Dr. Hillel Gershuni')
      .up()
      .ele('resp')
      .txt('Editor')
      .up()
      .up()
      .ele('respStmt')
      .ele('name')
      .txt('Yaron Bar')
      .up()
      .ele('resp')
      .txt('Developer')
      .up()
      .up()
      .up();

    const text = root.ele('text');

    m.lines.forEach((l) => {
      const lineTEI = text.ele('l');
      if (l.sugiaName) {
        text.ele('title').att('type', 'sub').txt(l.sugiaName);
      }
      l.sublines.forEach((subline) => {
        const sublineTEI = lineTEI.ele('s');

        const appTEI = sublineTEI.ele('app');

        appTEI.ele('lem').txt(subline.text);
        subline.synopsis.forEach((synopsis) => {
          if (synopsis.text.simpleText) {
            appTEI
              .ele('rdg')
              .att('wit', `#${synopsis.id}`)
              .txt(synopsis.text.simpleText);
          }
        });
      });
    });

    // convert the XML tree to string
    const xml = root.end({ prettyPrint: true });

    return xml;
  }

  async getChapter(
    tractate: string,
    chapter: string,
    mishna = 1,
  ): Promise<any> {
    const mishnaiot = await this.mishnaRepository.getAllChapter(
      tractate,
      chapter,
    );
    const mishnaDocument = mishnaiot[mishna - 1];
    if (!mishnaDocument) {
      throw new BadRequestException('Mishna not found');
    }

    // `totalMishnaiot` drives chapter-level pagination on the FE; shrink it by the
    // number of unify operations so the count matches the overlaid nav list.
    const totalMishnaiot = await this.halachaOverrideService.overlaidChapterCount(
      tractate,
      chapter,
      mishnaiot.length,
    );

    const richTextsMishnas = mishnaiot.map((m: Mishna) => {
      return {
        mishna: m.mishna,
        richTextMishna: m.richTextMishna,
      };
    });

    return {
      tractate,
      chapter,
      totalMishnaiot,
      richTextsMishnas,
      //@ts-ignore
      mishnaDocument: { ...mishnaDocument._doc },
      mishna,
    };
  }

  async searchText(query: string): Promise<any> {
    const queryObj = base64ToJson(query);
    const raw = await this.mishnaRepository.searchText(queryObj);
    // Override-aware decoration: stamps `part` on results inside a split halacha and
    // rewrites guids to canonical sources for unified halachas, so search-result clicks
    // land directly on the correct URL.
    if (queryObj.tractate) {
      return this.halachaOverrideService.decorateSearchResults(
        queryObj.tractate,
        raw,
      );
    }
    // All-tractate results still need per-tractate override decoration, and the
    // original order (the aggregation's $limit ranking) has to survive grouping.
    const byTractate = new Map<string, { item: any; index: number }[]>();
    raw.forEach((item, index) => {
      const tractate = tractateIdFromGuid(item.guid) ?? '';
      const group = byTractate.get(tractate) ?? [];
      group.push({ item, index });
      byTractate.set(tractate, group);
    });
    const decorated = new Array(raw.length);
    for (const [tractate, group] of byTractate) {
      const groupResults =
        await this.halachaOverrideService.decorateSearchResults(
          tractate,
          group.map((entry) => entry.item),
        );
      group.forEach((entry, i) => {
        decorated[entry.index] = groupResults[i];
      });
    }
    return decorated;
  }

  async saveMishna(
    guid: string,
    updateMishnaDto: UpdateMishnaDto,
  ): Promise<Mishna> {
    const filter = {
      guid,
    };
    return this.mishnaModel
      .findOneAndUpdate(filter, updateMishnaDto, { new: true })
      .lean();
  }

  async getTractate(tractate: string): Promise<Tractate> {
    const doc = await this.tractateRepository.get(tractate);
    if (!doc) return doc;
    // Overlay nav list with unify overrides (splits don't alter the list).
    return this.halachaOverrideService.overlayTractateNavList(doc as any);
  }

  /**
   * `opts.raw=true` returns the un-overlaid tractate list — used by the admin nav bar
   * so editors can navigate to each underlying source halacha independently
   * (e.g. ב and ג separately when ב-ג is unified). View-side callers omit `raw` and
   * keep today's override-aware merged navigation.
   */
  async getAllTractates(opts: { raw?: boolean } = {}): Promise<any> {
    const tractates = await this.tractateRepository.getAll();
    if (!Array.isArray(tractates)) return tractates;
    if (opts.raw) return tractates;
    return Promise.all(
      tractates.map((t) =>
        this.halachaOverrideService.overlayTractateNavList(t as any),
      ),
    );
  }

  getTractateSettings(tractate: string): any {
    return {
      ...tractateSettings[tractate],
      synopsisList,
    };
  }

  getChapterId(tractate: string, chapter: string, mishna: string): string {
    return `${tractate}_${chapter}_${mishna}`;
  }
  async upsertMishna(
    tractate: string,
    chapter: string,
    mishna: string,
    createMishnaDto: CreateMishnaDto,
  ): Promise<Mishna> {
    const guid = this.mishnaRepository.getGUID(tractate, chapter, mishna);

    const mishnaDocument = await this.mishnaModel.findOneAndUpdate(
      { guid },
      {
        guid,
        tractate,
        chapter,
        mishna,
        ...createMishnaDto,
      },
      {
        upsert: true,
        new: true,
        setDefaultsOnInsert: true,
      },
    );
    return mishnaDocument;
  }

  async updateMishnaInTractate(mishnaDocument: Mishna): Promise<void> {
    // get tractate
    const tractateDocument = await this.tractateRepository.upsert(
      mishnaDocument.tractate,
    );
    this.tractateRepository.addMishnaToChapter(
      tractateDocument,
      mishnaDocument,
    );
    await tractateDocument.save();
  }

  async updatePage(updateMishnaDto: UpdateMishnaDto) {
    return {
      updateMishnaDto,
    };
  }

  async setLine(
    tractate: iTractate,
    chapter: string,
    mishna: string,
    setLineDto: SetLineDto,
  ): Promise<void> {
    const mishnaDocument = await this.upsertMishna(
      tractate.title_eng,
      chapter,
      mishna,
      {},
    );
    const found = mishnaDocument.lines.findIndex(
      (line) => line.lineNumber === setLineDto.line,
    );
    if (found !== -1) {
      // console.log('found ', found);
      mishnaDocument.lines[found] = {
        lineNumber: setLineDto.line,
        mainLine: setLineDto.text,
        sugiaName: undefined,
      };
    } else {
      mishnaDocument.lines.push({
        lineNumber: setLineDto.line,
        originalLineNumber: setLineDto.originalLineNumber,
        mainLine: setLineDto.text,
        sugiaName: undefined,
      });
      mishnaDocument.lines = _.orderBy(
        mishnaDocument.lines,
        ['lineNumber'],
        ['asc'],
      );
    }
    mishnaDocument.previous = {
      tractate: tractate.title_eng,
      chapter,
      mishna,
    };
    mishnaDocument.next = {
      tractate: tractate.title_eng,
      chapter,
      mishna,
    };
    await mishnaDocument.save();

    // now update reference in tractate
    await this.updateMishnaInTractate(mishnaDocument);
  }

  async updateMishnaLine(
    tractate: string,
    line: string,
    updateMishnaLine: UpdateMishnaLineDto,
  ): Promise<any> {
    const mishnaDoc = await this.mishnaModel.findOne({
      tractate,
      'lines.lineNumber': line,
    });
    const lineIndex = mishnaDoc.lines.findIndex(
      (lineItem) => lineItem.lineNumber === line,
    );
    mishnaDoc.lines[lineIndex].sublines = updateMishnaLine.sublines;
    mishnaDoc.markModified('lines');
    return mishnaDoc.save();
  }

  async getPreviousMishna(
    tractate: string,
    chapter: string,
    mishna: string,
  ): Promise<MishnaLink> {
    if (mishna === '001' && chapter === '001') {
      return null;
    }

    // need to find first existing mishna (sometimes a mishna is missing so we need to repeat the search)
    if (mishna !== '001') {
      let previousMishna = null;
      let tryMishna = numeral(parseInt(mishna) - 1).format('000');
      while (tryMishna !== '000' && !previousMishna) {
        previousMishna = await this.mishnaRepository.find(
          tractate,
          chapter,
          tryMishna,
        );
        // not found, continue looking
        if (!previousMishna) {
          tryMishna = numeral(parseInt(tryMishna) - 1).format('000');
        }
      }

      if (previousMishna) {
        const lineFrom = previousMishna.lines[0].lineNumber;
        const lineTo =
          previousMishna.lines[previousMishna.lines.length - 1].lineNumber;
        return {
          tractate,
          chapter,
          mishna: tryMishna,
          lineFrom,
          lineTo,
        };
      }
    }
    // if need to go back one chapter
    const tractateDoc = await this.tractateRepository.get(tractate, true);
    const sortedLastDown = tractateDoc.chapters.sort(
      (a, b) => parseInt(b.id) - parseInt(a.id),
    );

    const previousChapter = sortedLastDown.find(
      (c) => parseInt(c.id) < parseInt(chapter),
    );
    if (!previousChapter) {
      return null;
    }
    const lastMishnaInPreviousChapter =
      previousChapter.mishnaiot[previousChapter.mishnaiot.length - 1];
    const previousMishna = await this.mishnaRepository.find(
      tractate,
      previousChapter.id,
      lastMishnaInPreviousChapter.mishna,
    );
    if (previousMishna) {
      const lineFrom = previousMishna.lines[0].lineNumber;
      const lineTo =
        previousMishna.lines[previousMishna.lines.length - 1].lineNumber;
      return {
        tractate,
        chapter: previousChapter.id,
        mishna: lastMishnaInPreviousChapter.mishna,
        lineFrom,
        lineTo,
      };
    }
  }

  async getNextMishna(
    tractate: string,
    chapter: string,
    mishna: string,
  ): Promise<MishnaLink> {
    let nextChapter = chapter;
    let nextMishnaDoc = null;
    let nextMishna = mishna;
    const currentMishnaiot = (
      await this.tractateRepository.get(tractate, true)
    ).chapters.find((c) => c.id === chapter).mishnaiot;

    // while can traverse the mishnaiot
    while (
      currentMishnaiot.some((m) => parseInt(m.mishna) > parseInt(nextMishna)) &&
      !nextMishnaDoc
    ) {
      // increment mishna
      nextMishna = numeral(parseInt(nextMishna) + 1).format('000');
      nextMishnaDoc = await this.mishnaRepository.find(
        tractate,
        chapter,
        nextMishna,
      );
    }
    if (!nextMishnaDoc) {
      // increment a chapter
      nextChapter = numeral(parseInt(chapter) + 1).format('000');
      nextMishna = '001';
      nextMishnaDoc = await this.mishnaRepository.find(
        tractate,
        nextChapter,
        nextMishna,
      );
    }

    if (nextMishnaDoc) {
      const lineFrom = nextMishnaDoc.lines[0].lineNumber;
      const lineTo =
        nextMishnaDoc.lines[nextMishnaDoc.lines.length - 1].lineNumber;
      return {
        tractate,
        chapter: nextChapter,
        mishna: nextMishna,
        lineFrom,
        lineTo,
      };
    }
    return null;
  }
}
