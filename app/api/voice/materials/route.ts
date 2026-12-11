import { authenticatedStudyClient, ownedStoragePath } from '@/lib/subscription-runtime';
import { subscriptionsEnabled } from '@/lib/subscriptions';
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { extractLectureText } from '@/lib/curriculum/extract-text';
import { getLectureFileExtension, isSupportedLectureFile, normalizeLectureFileName, normalizeLectureMimeType } from '@/lib/curriculum/file-types';
import { detectMaterialBranches } from '@/lib/curriculum/material-profile';
import { extractSlideVisuals } from '@/lib/curriculum/extract-slide-visuals';
import { includesLiveClass } from '@/lib/plans';
import { createClassMaterialMap } from '@/lib/ai/live-class-material-map';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const STORAGE_BUCKET = 'ephemeral_class_materials';
const MAX_FILE_SIZE = 20 * 1024 * 1024;

function safeBaseName(fileName: string) {
  return (fileName.replace(/\.[^.]*$/, '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 120) || 'lecture-material');
}

export async function POST(request: Request) {
  const authClient = await createClient();
  const { data: { user } } = await authClient.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Sign in before uploading Live Class material.' }, { status: 401 });
  const supabase = authenticatedStudyClient(authClient,user);
  if (subscriptionsEnabled()) {
  const {error:refreshError}=await authClient.rpc('refresh_my_subscription');
  if(refreshError)return NextResponse.json({error:'Unable to refresh your subscription. Please retry.'},{status:503});
  const { data: accessProfile } = await supabase.from('profiles').select('role, plan, plan_expires_at').eq('id', user.id).maybeSingle();
  const activePlan = Boolean(accessProfile?.plan && includesLiveClass(accessProfile.plan)
    && (!accessProfile.plan_expires_at || new Date(accessProfile.plan_expires_at) > new Date()));
  if (accessProfile?.role !== 'admin' && !activePlan) {
    return NextResponse.json({ error: 'Lecture uploads for Live Class require an active paid plan.' }, { status: 403 });
  }

  }

  // Large files go directly from the learner's browser to private Supabase
  // Storage. A 20 MB PDF must not transit Vercel's small request-body limit.
  let value: File;
  let temporarySourcePath: string | null = null;
  if (request.headers.get('content-type')?.includes('application/json')) {
    const body = await request.json().catch(() => ({}));
    if (body.action === 'prepare') {
      const fileName = typeof body.fileName === 'string' ? body.fileName.slice(0, 180) : '';
      const mimeType = typeof body.mimeType === 'string' ? body.mimeType.slice(0, 130) : '';
      const fileSize = Number(body.fileSize);
      if (!isSupportedLectureFile(fileName, mimeType) || !Number.isFinite(fileSize) || fileSize <= 0 || fileSize > MAX_FILE_SIZE) {
        return NextResponse.json({ error: 'Choose a supported PDF, DOC, DOCX, PPTX or TXT file smaller than 20 MB.' }, { status: 400 });
      }
      const extension = getLectureFileExtension(fileName, mimeType);
      const uploadPath = `${user.id}/class_${crypto.randomUUID()}/${safeBaseName(fileName)}.${extension}`;
      const { data, error } = await supabase.storage.from(STORAGE_BUCKET).createSignedUploadUrl(uploadPath);
      if (error || !data?.token) {
        return NextResponse.json({ error: 'Unable to prepare a secure lecture upload.' }, { status: 500 });
      }
      return NextResponse.json({ path: uploadPath, token: data.token });
    }
    if (body.action !== 'parse' || typeof body.path !== 'string') {
      return NextResponse.json({ error: 'Invalid lecture upload request.' }, { status: 400 });
    }
    const rawPath = body.path;
    const rawName = rawPath.split('/').at(-1) || '';
    const allowed = ownedStoragePath(user.id,rawPath) && rawPath.startsWith(`${user.id}/class_`)
      && /^[a-f0-9-]{36}$/.test(rawPath.split('/')[1]?.replace(/^class_/, '') || '')
      && /^[a-z0-9._-]+\.(?:pdf|doc|docx|pptx|txt)$/i.test(rawName)
      && rawPath.split('/').length === 3 && !rawPath.includes('..');
    if (!allowed) return NextResponse.json({ error: 'Invalid lecture upload path.' }, { status: 403 });
    temporarySourcePath = rawPath;
    const { data: downloaded, error } = await supabase.storage.from(STORAGE_BUCKET).download(rawPath);
    if (error || !downloaded) return NextResponse.json({ error: 'The uploaded lecture could not be retrieved for parsing.' }, { status: 422 });
    if (downloaded.size > MAX_FILE_SIZE || downloaded.size <= 0) {
      await supabase.storage.from(STORAGE_BUCKET).remove([rawPath]);
      return NextResponse.json({ error: 'The uploaded lecture is empty or exceeds 20 MB.' }, { status: 413 });
    }
    value = new File([await downloaded.arrayBuffer()], rawName, { type: normalizeLectureMimeType(rawName) });
  } else {
    // Compatibility for existing small-file clients.
    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      return NextResponse.json({ error: 'The lecture file could not be read.' }, { status: 400 });
    }
    const submitted = formData.get('file');
    if (!(submitted instanceof File)) return NextResponse.json({ error: 'Choose a lecture file.' }, { status: 400 });
    value = submitted;
  }
  if (value.size <= 0 || value.size > MAX_FILE_SIZE) return NextResponse.json({ error: 'Lecture files must be 20 MB or smaller.' }, { status: 413 });
  if (!isSupportedLectureFile(value.name, value.type)) {
    return NextResponse.json({ error: 'Use PDF, DOC, DOCX, PPTX or TXT files.' }, { status: 415 });
  }
  let extractedText: string;
  try {
    const normalizedName = normalizeLectureFileName(value.name, value.type);
    const normalizedFile = new File([await value.arrayBuffer()], normalizedName, { type: normalizeLectureMimeType(normalizedName, value.type) });
    extractedText = await extractLectureText(normalizedFile,{requireCompleteText:true});
  } catch (parseError) {
    console.error('Live Class document extraction error', {
      extension: getLectureFileExtension(value.name, value.type),
      errorType: parseError instanceof Error ? parseError.name : 'unknown',
    });
    if (temporarySourcePath) await supabase.storage.from(STORAGE_BUCKET).remove([temporarySourcePath]);
    if (parseError instanceof Error && parseError.message.startsWith('Lecture text exceeds')) {
      return NextResponse.json({ error: parseError.message }, { status: 413 });
    }
    if(parseError instanceof Error && parseError.message.startsWith('Lecture contains'))return NextResponse.json({error:parseError.message},{status:422});
    return NextResponse.json({
      error: 'This file could not be parsed. Check that the PDF is readable and not password-protected or image-only. Scanned PDFs currently need a text-readable version.',
    }, { status: 422 });
  }
  if (!extractedText.trim()) {
    if (temporarySourcePath) await supabase.storage.from(STORAGE_BUCKET).remove([temporarySourcePath]);
    return NextResponse.json({ error: 'No readable text was found. Scanned or image-only files need OCR or a text-readable version.' }, { status: 422 });
  }

  const outputName = `${safeBaseName(value.name)}.parsed.txt`;
  const storagePath = `${user.id}/class_${crypto.randomUUID()}/${outputName}`;
  const { error: uploadError } = await supabase.storage
    .from(STORAGE_BUCKET)
    .upload(storagePath, Buffer.from(extractedText, 'utf8'), { contentType: 'text/plain; charset=utf-8', upsert: false });
  if (uploadError) {
    console.error('Live Class DOC extraction upload failed:', uploadError);
    return NextResponse.json({ error: 'The extracted lecture text could not be saved for this class. Please try again.' }, { status: 500 });
  }

  const { data: signedData, error: signedError } = await supabase.storage.from(STORAGE_BUCKET).createSignedUrl(storagePath, 2 * 60 * 60);
  if (signedError || !signedData?.signedUrl) {
    await supabase.storage.from(STORAGE_BUCKET).remove([storagePath]);
    return NextResponse.json({ error: 'The tutor could not be given temporary access to this lecture file. Please retry.' }, { status: 500 });
  }

  let materialMapUrl: string | null = null;
  const storedPaths = [storagePath];
  const extractedImages: Array<{pageNumber:number;imageNumber:number;width:number;height:number;url:string;path:string}> = [];
  let visualExtractionStatus: 'complete'|'no_embedded_images'|'not_supported'|'failed' = 'not_supported';
  if (/\.(?:pdf|pptx)$/i.test(value.name)) {
    try {
      const images = await extractSlideVisuals(Buffer.from(await value.arrayBuffer()), value.name);
      const folder = storagePath.slice(0, storagePath.lastIndexOf('/'));
      for (const image of images) {
        const imagePath = `${folder}/visuals/page-${String(image.pageNumber).padStart(4,'0')}-image-${String(image.imageNumber).padStart(2,'0')}.webp`;
        const {error:imageError} = await supabase.storage.from(STORAGE_BUCKET)
          .upload(imagePath, image.buffer, {contentType:image.contentType,upsert:false});
        if (imageError) throw imageError;
        storedPaths.push(imagePath);
        const {data:imageLink,error:linkError} = await supabase.storage.from(STORAGE_BUCKET).createSignedUrl(imagePath, 2 * 60 * 60);
        if (linkError || !imageLink?.signedUrl) throw linkError || new Error('Image URL unavailable');
        extractedImages.push({pageNumber:image.pageNumber,imageNumber:image.imageNumber,width:image.width,height:image.height,url:imageLink.signedUrl,path:imagePath});
      }
      visualExtractionStatus = extractedImages.length ? 'complete' : 'no_embedded_images';
    } catch (visualError) {
      await supabase.storage.from(STORAGE_BUCKET).remove(storedPaths.slice(1)).catch(() => undefined);
      storedPaths.splice(1);
      extractedImages.splice(0);
      visualExtractionStatus = 'failed';
      console.warn('Live Class embedded image extraction unavailable', {
        extension: getLectureFileExtension(value.name,value.type),
        errorType: visualError instanceof Error ? visualError.name : 'unknown',
      });
    }
  }
  try {
    const materialMap = {...await createClassMaterialMap(extractedText, value.name), visuals: extractedImages.map(({pageNumber,imageNumber,width,height,url})=>({pageNumber,imageNumber,width,height,url}))};
    const mapPath = storagePath.replace(/\.parsed\.txt$/, '.class-map.json');
    const { error: mapError } = await supabase.storage.from(STORAGE_BUCKET)
      .upload(mapPath, Buffer.from(JSON.stringify(materialMap), 'utf8'), {contentType:'application/json',upsert:false});
    if (!mapError) {
      storedPaths.push(mapPath);
      const {data: mapLink} = await supabase.storage.from(STORAGE_BUCKET).createSignedUrl(mapPath, 2 * 60 * 60);
      materialMapUrl = mapLink?.signedUrl || null;
    }
  } catch {
    console.warn('Structured class mapping unavailable; extracted lecture text remains accessible.');
  }
  if (temporarySourcePath) {
    await supabase.storage.from(STORAGE_BUCKET).remove([temporarySourcePath]).catch(() => undefined);
  }
  const profile = detectMaterialBranches(extractedText, value.name, extractedText.length);
  return NextResponse.json({
    path: storagePath,
    paths: storedPaths,
    materialMapUrl,
    visuals: extractedImages.map(({pageNumber,imageNumber,width,height,url})=>({pageNumber,imageNumber,width,height,url})),
    visualExtractionStatus,
    signedUrl: signedData.signedUrl,
    parsed: true,
    sourceFileName: value.name,
    sourceExtension: getLectureFileExtension(value.name, value.type),
    extractedCharacterCount: extractedText.length,
    materialProfile: profile,
  });
}
