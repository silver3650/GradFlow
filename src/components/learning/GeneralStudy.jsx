import React, { useState, useEffect } from 'react';
import { supabase } from '../../supabaseClient';
import { callGeminiAPI } from '../../utils/geminiAPI'; 
import { getChoseong } from '../../utils/learningData';
import { 
  UploadCloud, Repeat, PenTool, Brain, CheckSquare, 
  ArrowLeft, Lightbulb, ChevronRight, ChevronLeft, CheckCircle, XCircle,
  FileText, RefreshCw, Trash2, ChevronUp, Search, X, HelpCircle, Play, Edit3, Save, Zap
} from 'lucide-react';

// 잘린 JSON 꼬리, 줄바꿈, 쉼표 오류까지 복구하는 강화된 AI 응답 파서
const parseAIResponse = (text) => {
  if (!text) throw new Error("AI로부터 빈 응답을 받았습니다.");
  let cleaned = text.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();

  const firstBracket = cleaned.indexOf('[');
  const firstBrace = cleaned.indexOf('{');
  let startIdx = -1;
  if (firstBracket !== -1 && firstBrace !== -1) startIdx = Math.min(firstBracket, firstBrace);
  else if (firstBracket !== -1) startIdx = firstBracket;
  else if (firstBrace !== -1) startIdx = firstBrace;

  if (startIdx !== -1) cleaned = cleaned.substring(startIdx);

  if (cleaned.startsWith('[') && !cleaned.endsWith(']')) {
    const lastBrace = cleaned.lastIndexOf('}');
    if (lastBrace !== -1) {
      cleaned = cleaned.substring(0, lastBrace + 1) + ']';
    }
  } else if (cleaned.startsWith('{') && !cleaned.endsWith('}')) {
    const lastBracket = cleaned.lastIndexOf(']');
    const lastBrace = cleaned.lastIndexOf('}');
    const lastValid = Math.max(lastBracket, lastBrace);
    if (lastValid !== -1) {
      cleaned = cleaned.substring(0, lastValid + 1) + '}';
    }
  }

  cleaned = cleaned.replace(/,\s*([\]}])/g, '$1');

  try {
    return JSON.parse(cleaned);
  } catch (error) {
    const endChar = cleaned.startsWith('[') ? ']' : '}';
    let end = cleaned.lastIndexOf(endChar);
    while (end !== -1) {
      try {
        const candidate = cleaned.substring(0, end + 1);
        return JSON.parse(candidate);
      } catch (e2) {
        const prevBrace = cleaned.lastIndexOf('}', end - 1);
        if (prevBrace === -1) break;
        cleaned = cleaned.substring(0, prevBrace + 1) + ']';
        end = cleaned.length - 1;
      }
    }
    console.error("AI 응답 JSON 파싱 실패:", text);
    throw new Error("AI 응답 데이터 형식이 손상되었습니다.");
  }
};

// 브라우저 내장 엔진을 이용한 Word(.docx) 본문 텍스트 추출기
const extractTextFromDocx = async (arrayBuffer) => {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);

  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("올바른 .docx 파일 형식이 아닙니다.");

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');

  for (let i = 0; i < totalEntries; i++) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);

    const fileName = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    if (fileName === 'word/document.xml') {
      const lNameLen = view.getUint16(localHeaderOffset + 26, true);
      const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const compData = bytes.subarray(dataStart, dataStart + compSize);

      let xmlText = '';
      if (method === 0) {
        xmlText = decoder.decode(compData);
      } else if (method === 8) {
        const ds = new DecompressionStream('deflate-raw');
        const stream = new Blob([compData]).stream().pipeThrough(ds);
        xmlText = await new Response(stream).text();
      } else {
        throw new Error("지원하지 않는 압축 방식의 DOCX 파일입니다.");
      }

      const xmlDoc = new DOMParser().parseFromString(xmlText, 'text/xml');
      const paragraphs = Array.from(xmlDoc.getElementsByTagName('w:p'));
      return paragraphs
        .map(p => Array.from(p.getElementsByTagName('w:t')).map(t => t.textContent).join(''))
        .filter(line => line.trim() !== '')
        .join('\n');
    }
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error("워드 문서에서 본문(word/document.xml)을 찾을 수 없습니다.");
};

// 긴 텍스트를 15줄 단위로 안전하게 분할하여 토큰 초과 방지
const splitTextIntoChunks = (text, maxLinesPerChunk = 15) => {
  if (!text) return [''];
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '');
  if (lines.length <= maxLinesPerChunk) return [text];

  const chunks = [];
  for (let i = 0; i < lines.length; i += maxLinesPerChunk) {
    chunks.push(lines.slice(i, i + maxLinesPerChunk).join('\n'));
  }
  return chunks;
};

// 한글 초성 및 영문 첫글자 힌트 생성기
const getSmartChoseong = (text) => {
  if (!text) return '';
  const hasHangul = /[가-힣]/.test(text);
  if (hasHangul) {
    return getChoseong(text);
  }
  return text
    .split(/\s+/)
    .map(word => (word.length <= 1 ? word : word[0] + '_'.repeat(Math.min(word.length - 1, 5))))
    .join(' ');
};

// 괄호 빈칸 토큰 파싱
const parseBlankTokens = (questionText) => {
  if (!questionText) return [];
  const tokens = [];
  const doubleBraceRegex = /\(\s*\{\{(.*?)\}\}\s*\)|\{\{(.*?)\}\}/g;
  let lastIndex = 0;
  let match;
  let blankIdx = 0;

  while ((match = doubleBraceRegex.exec(questionText)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', text: questionText.slice(lastIndex, match.index) });
    }
    const ans = (match[1] !== undefined ? match[1] : match[2]).trim();
    tokens.push({ type: 'blank', index: blankIdx++, answer: ans });
    lastIndex = doubleBraceRegex.lastIndex;
  }

  if (tokens.length > 0) {
    if (lastIndex < questionText.length) {
      tokens.push({ type: 'text', text: questionText.slice(lastIndex) });
    }
    return tokens;
  }

  const parenRegex = /\(([^()]+)\)/g;
  lastIndex = 0;
  while ((match = parenRegex.exec(questionText)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', text: questionText.slice(lastIndex, match.index) });
    }
    tokens.push({ type: 'blank', index: blankIdx++, answer: match[1].trim() });
    lastIndex = parenRegex.lastIndex;
  }
  if (lastIndex < questionText.length) {
    tokens.push({ type: 'text', text: questionText.slice(lastIndex) });
  }
  return tokens;
};

// AI 없이 "(정답)" 형식의 텍스트를 즉시 괄호 빈칸 DB 객체로 변환
const parseRawParenthesesDirectly = (rawText, subjectName, userId) => {
  if (!rawText) return [];
  const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const ts = Date.now();
  const results = [];

  lines.forEach((line, idx) => {
    // (정답) 또는 ({{정답}}) 포함 여부 확인
    const hasParen = /\([^()]+\)/.test(line) || /\{\{.*?\}\}/.test(line);
    if (!hasParen) return;

    // 이미 {{}}로 감싸져 있지 않은 일반 (정답)을 ({{정답}})으로 변환
    const formattedQuestion = line.replace(/\(\s*(?!\{\{)([^()]+?)(?<!\}\})\s*\)/g, (_, inner) => `({{${inner.trim()}}})`);
    const blankTokens = parseBlankTokens(formattedQuestion).filter(t => t.type === 'blank');
    if (blankTokens.length === 0) return;

    const answerList = blankTokens.map(t => t.answer);
    results.push({
      id: `b_${ts}_direct_${idx}_${Math.random().toString(36).slice(2, 6)}`,
      user_id: userId,
      subject: subjectName,
      type: 'blank',
      question: formattedQuestion,
      options: answerList,
      answer: answerList.join(', '),
      explanation: ''
    });
  });

  return results;
};

// 목록 미리보기용 마스킹
const formatBlankPreview = (questionText) => {
  if (!questionText) return '';
  return questionText
    .replace(/\(\s*\{\{.*?\}\}\s*\)/g, '(      )')
    .replace(/\{\{.*?\}\}/g, '(      )');
};

const highlightText = (text, keywords) => {
  if (!text) return '';
  if (!keywords || keywords.length === 0) return text;
  
  const validKeywords = keywords.filter(k => k && k.trim() !== '');
  if (validKeywords.length === 0) return text;
  
  const escaped = validKeywords
    .map(k => k.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .sort((a, b) => b.length - a.length);
    
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = text.split(regex);
  
  return parts.map((part, i) => {
    if (escaped.some(k => new RegExp(`^${k}$`, 'i').test(part))) {
      return (
        <mark key={i} className="bg-amber-200 text-amber-900 px-1 rounded-sm font-extrabold shadow-sm">
          {part}
        </mark>
      );
    }
    return part;
  });
};

const generateBlanksLocally = (text, keywords) => {
  if (!text) return [];
  const validKeywords = (keywords || []).filter(k => k && k.trim() !== '');
  if (validKeywords.length === 0) return [{ isBlank: false, text }];
  
  const escaped = validKeywords
    .map(k => k.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .sort((a, b) => b.length - a.length);
    
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = text.split(regex);
  
  return parts.map(part => {
    if (part === '') return null;
    if (escaped.some(k => new RegExp(`^${k}$`, 'i').test(part))) {
      return { isBlank: true, text: part };
    }
    return { isBlank: false, text: part };
  }).filter(Boolean);
};

const sortKeywordsByText = (keywords, text) => {
  if (!text) return keywords;
  return [...keywords].sort((a, b) => {
    const indexA = text.indexOf(a);
    const indexB = text.indexOf(b);
    if (indexA !== -1 && indexB !== -1) return indexA - indexB;
    if (indexA !== -1) return -1;
    if (indexB !== -1) return 1;
    return 0;
  });
};

export default function GeneralStudy({ onBack, onNavigate }) {
  const [generalTab, setGeneralTab] = useState('study'); 
  const [toastMsg, setToastMsg] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analyzeProgress, setAnalyzeProgress] = useState('');

  const [generalData, setGeneralData] = useState([]); 
  const [quizData, setQuizData] = useState([]); 
  const [generalReviewList, setGeneralReviewList] = useState([]); 
  const [registeredCourses, setRegisteredCourses] = useState([]); 

  const [showTopBtn, setShowTopBtn] = useState(false);

  useEffect(() => {
    fetchMyData();

    const handleScroll = () => {
      const currentScrollY = document.documentElement.scrollTop || document.body.scrollTop || document.querySelector('main')?.scrollTop || 0;
      setShowTopBtn(currentScrollY > 300);
    };

    const mainContainer = document.querySelector('main');
    if (mainContainer) mainContainer.addEventListener('scroll', handleScroll);
    window.addEventListener('scroll', handleScroll);

    return () => {
      if (mainContainer) mainContainer.removeEventListener('scroll', handleScroll);
      window.removeEventListener('scroll', handleScroll);
    };
  }, []);

  const scrollToTop = () => {
    const mainContainer = document.querySelector('main');
    if (mainContainer) mainContainer.scrollTo({ top: 0, behavior: 'smooth' });
    else window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const fetchMyData = async () => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;

    const [essaysRes, quizzesRes, reviewsRes, coursesRes] = await Promise.all([
      supabase.from('general_essays').select('*').eq('user_id', user.id).order('created_at', { ascending: false }),
      supabase.from('general_quizzes').select('*').eq('user_id', user.id).order('created_at', { ascending: false }),
      supabase.from('general_reviews').select('*').eq('user_id', user.id).order('created_at', { ascending: false }),
      supabase.from('courses').select('name').eq('user_id', user.id) 
    ]);

    if (essaysRes.data) {
      setGeneralData(essaysRes.data.map(d => ({
        id: d.id,
        subject: d.subject,
        question: d.question,
        parsedStructure: d.parsed_structure,
        blanks: d.blanks
      })));
    }
    if (quizzesRes.data) setQuizData(quizzesRes.data);
    if (reviewsRes.data) {
      setGeneralReviewList(reviewsRes.data.map(d => ({
        reviewId: d.id,
        ...d.quiz_data
      })));
    }
    if (coursesRes.data) {
      setRegisteredCourses(coursesRes.data.map(c => c.name));
    }
  };

  const showToast = (msg) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(''), 4000);
  };

  const buildPromptForType = (qType, sourceText) => {
    if (qType === 'blank') {
      return `
다음 입력된 자료를 분석하여 시험 대비용 '괄호 안에 빈칸 채우기' 문제를 생성해줘.
[최고 수준 경고 - JSON 문법 절대 엄수]
응답은 반드시 마크다운(\`\`\`)을 제외한 순수 JSON 배열([ {...}, {...} ]) 포맷만 반환해.

[입력 자료]
${sourceText}

[요구사항]
1. 자료에 이미 괄호 '(   )'나 '(정답)' 형태의 빈칸 시험문제가 있다면 **단 한 문항도 빠뜨리지 말고 모두 추출**하고, 빈칸에 들어갈 정확한 정답을 채워 넣을 것.
2. 일반 강의록이나 요약문이라면 시험에 출제될 핵심 개념·용어·인명·연도·핵심어를 선정하여 문장 내 괄호 빈칸 문제로 변환할 것.
3. 'question' 문자열 안에서 빈칸이 들어갈 괄호는 반드시 \`({{정답}})\` 형식으로 감싸서 표기할 것. (예: "칼빈은 제네바에서 ({{기독교 강요}})를 저술하였으며, 교회의 4대 직분으로 목사, 교사, ({{장로}}), 집사를 제시하였다.")
4. 한 문항당 1~4개의 핵심 괄호 빈칸을 배치할 것.
5. 'answers' 배열에는 해당 문항의 정답들을 순서대로 담고, 'explanation'에는 핵심 해설을 간략히 기재할 것.

[출력 JSON 포맷 예시 - 반드시 배열([]) 객체로 반환할 것]
[
  {
    "question": "1. 구약성서(타낙)는 율법서(토라), ({{예언서}})(느비임), ({{성문서}})(케투빔)의 세 부분으로 구성된다.",
    "answers": ["예언서", "성문서"],
    "explanation": "히브리 성경의 3부 구분인 토라, 느비임, 케투빔에 관한 핵심 개념입니다."
  }
]
`;
    } else if (qType === 'quiz') {
      return `
다음 입력된 자료를 분석하여 객관식 및 단답형 퀴즈 데이터를 생성해줘.
[최고 수준 경고 - JSON 문법 절대 엄수]
응답은 반드시 마크다운(\`\`\`)을 제외한 순수 JSON 배열([ {...}, {...} ]) 포맷만 반환해.

[입력 자료]
${sourceText}

[요구사항]
1. 자료에 기존 객관식/단답형 문제가 있다면 모두 추출하고, 일반 본문이라면 핵심 내용을 바탕으로 '객관식(multiple)'과 '단답형(short)' 문제를 골고루 생성할 것.
2. 'multiple' 타입은 "options" 배열(4개)과 정확히 일치하는 "answer" 문자열을 가져야 함.
3. 'short' 타입은 "answer"에 1~3단어 이내의 핵심 명사를 기재할 것 ("options"는 빈 배열).
4. 각 문제에 대한 상세한 해설을 "explanation"에 기재할 것.

[출력 JSON 포맷 예시 - 반드시 배열([]) 객체로 반환할 것]
[
  {
    "type": "multiple",
    "question": "다음 중 ~에 대한 설명으로 올바른 것은?",
    "options": ["보기1", "보기2", "보기3", "보기4"],
    "answer": "보기2",
    "explanation": "보기2가 정답인 이유입니다."
  }
]
`;
    } else {
      return `
다음 입력된 자료를 분석하여 서술형 학습 데이터를 생성해줘.
[최고 수준 경고 - JSON 문법 절대 엄수]
응답은 반드시 마크다운(\`\`\`)을 제외한 순수 JSON 배열([ {...}, {...} ]) 포맷만 반환해.

[입력 자료]
${sourceText}

[요구사항]
1. 여러 문제가 있다면 분리하여 각각 객체로 만들고, 문제 문장을 명확히 작성할 것.
2. 모범 답안('original_answer')을 바탕으로 서론, 본론, 결론의 뼈대(parsedStructure)를 나누고 핵심 키워드 추출.
3. 내용을 요약하지 말고 원본(또는 생성된 답안) 텍스트를 그대로 넣어 빈칸 뚫기(blanks) 객체 생성.

[출력 JSON 포맷 예시 - 반드시 배열([]) 객체로 반환할 것]
[
  {
    "question": "1. 첫 번째 문제 문장",
    "original_answer": "모범 답안 전체 텍스트",
    "parsedStructure": {
      "intro": { "title": "서론", "content": "내용", "keywords": ["키워드1"] },
      "body": { "title": "본론", "content": "내용", "keywords": ["키워드2"] },
      "conclusion": { "title": "결론", "content": "내용", "keywords": ["키워드3"] }
    },
    "blanks": {
      "intro": [ { "isBlank": false, "text": "텍스트 " }, { "isBlank": true, "text": "키워드1" } ]
    }
  }
]
`;
    }
  };

  // AI 없이 괄호 문항을 즉시 DB에 직접 저장하는 핸들러
  const handleDirectBlankSave = async (payload) => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      showToast('로그인이 필요합니다.');
      return;
    }

    const subjectName = payload.subject || '일반과목 / 분류없음';
    const combinedText = [payload.question, payload.answer].filter(v => v && v.trim()).join('\n');
    const directItems = parseRawParenthesesDirectly(combinedText, subjectName, user.id);

    if (directItems.length === 0) {
      showToast('괄호 (정답) 형식이 포함된 문장이 없습니다. 예: 칼빈의 (기독교 강요)');
      return;
    }

    try {
      const { error } = await supabase.from('general_quizzes').insert(directItems);
      if (error) throw new Error(error.message);

      setQuizData(prev => [...directItems, ...prev]);
      setGeneralTab('study');
      showToast(`즉시 저장 완료! 총 ${directItems.length}개의 괄호 빈칸 문제가 등록되었습니다.`);
    } catch (err) {
      console.error("직접 저장 에러:", err);
      showToast(`저장 실패: ${err.message}`);
    }
  };

  const handleGeneralUpload = async (payload) => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      showToast('로그인이 필요합니다.');
      return;
    }

    setIsAnalyzing(true);
    setAnalyzeProgress('');
    setGeneralTab('study'); 

    const qType = payload.questionType || 'essay';
    const subjectName = payload.subject || '일반과목 / 분류없음';

    const combinedText = payload.type === 'text'
      ? [payload.question, payload.answer].filter(v => v && v.trim()).join('\n')
      : (payload.fileContent || '');

    try {
      const chunks = payload.base64 ? ['__PDF_OR_IMAGE__'] : splitTextIntoChunks(combinedText, 15);
      let totalSavedCount = 0;

      for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
        if (chunks.length > 1) {
          setAnalyzeProgress(`대량 문항 분할 처리 중 (${cIdx + 1} / ${chunks.length} 묶음)...`);
        }

        const sourceText = payload.base64
          ? '첨부된 PDF/이미지 문서의 전체 내용을 빠짐없이 정밀하게 읽고 분석해주세요.'
          : chunks[cIdx];

        const prompt = buildPromptForType(qType, sourceText);
        const apiPayload = payload.base64 ? { base64: payload.base64, mimeType: payload.mimeType } : null;
        const responseText = await callGeminiAPI(prompt, "일반 과목 자료 분석", apiPayload);
        let parsedAI = parseAIResponse(responseText);

        if (!Array.isArray(parsedAI)) {
          if (parsedAI.questions && Array.isArray(parsedAI.questions)) parsedAI = parsedAI.questions;
          else parsedAI = [parsedAI];
        }

        const batchTs = Date.now();

        if (qType === 'blank') {
          const newBlanks = parsedAI
            .filter(item => item && item.question)
            .map((item, idx) => {
              const parsedTokens = parseBlankTokens(item.question).filter(t => t.type === 'blank');
              const answerList = Array.isArray(item.answers) && item.answers.length > 0
                ? item.answers
                : parsedTokens.map(t => t.answer);
              return {
                id: `b_${batchTs}_${cIdx}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
                user_id: user.id,
                subject: subjectName,
                type: 'blank',
                question: item.question,
                options: answerList,
                answer: answerList.join(', '),
                explanation: item.explanation || ''
              };
            });

          if (newBlanks.length > 0) {
            const { error } = await supabase.from('general_quizzes').insert(newBlanks);
            if (error) throw new Error(`DB 저장 오류: ${error.message}`);
            setQuizData(prev => [...newBlanks, ...prev]);
            totalSavedCount += newBlanks.length;
          }
        } else if (qType === 'quiz') {
          const newQuizzes = parsedAI
            .filter(item => item && item.question)
            .map((item, idx) => ({
              id: `q_${batchTs}_${cIdx}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
              user_id: user.id,
              subject: subjectName,
              type: item.type || 'multiple',
              question: item.question,
              options: item.options || [],
              answer: item.answer || '',
              explanation: item.explanation || '해설이 제공되지 않았습니다.'
            }));

          if (newQuizzes.length > 0) {
            const { error } = await supabase.from('general_quizzes').insert(newQuizzes);
            if (error) throw new Error(`DB 저장 오류: ${error.message}`);
            setQuizData(prev => [...newQuizzes, ...prev]);
            totalSavedCount += newQuizzes.length;
          }
        } else {
          const newItems = parsedAI
            .filter(item => item && item.question)
            .map((item, idx) => ({
              id: `t_${batchTs}_${cIdx}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
              user_id: user.id,
              subject: subjectName,
              question: item.question,
              original_answer: item.original_answer || '',
              parsed_structure: item.parsedStructure || {},
              blanks: item.blanks || {}
            }));

          if (newItems.length > 0) {
            const { error } = await supabase.from('general_essays').insert(newItems);
            if (error) throw new Error(`DB 저장 오류: ${error.message}`);
            const formattedItems = newItems.map(item => ({ ...item, parsedStructure: item.parsed_structure }));
            setGeneralData(prev => [...formattedItems, ...prev]);
            totalSavedCount += newItems.length;
          }
        }
      }

      if (totalSavedCount > 0) {
        showToast(`저장 완료! 총 ${totalSavedCount}개의 문항이 추가되었습니다.`);
      } else {
        showToast('추출된 문항이 없습니다. 입력 내용을 확인해 주세요.');
      }
    } catch (error) {
      console.error("AI 연동/저장 에러:", error);
      // AI 서버 혼잡(503) 등으로 실패했을 때, 괄호 (정답) 문장이 포함되어 있으면 자동 로컬 저장으로 구제
      if (qType === 'blank' && !payload.base64 && combinedText) {
        const fallbackItems = parseRawParenthesesDirectly(combinedText, subjectName, user.id);
        if (fallbackItems.length > 0) {
          const { error: dbErr } = await supabase.from('general_quizzes').insert(fallbackItems);
          if (!dbErr) {
            setQuizData(prev => [...fallbackItems, ...prev]);
            showToast(`AI 서버 혼잡으로 괄호 문항 ${fallbackItems.length}개를 즉시 자동 저장했습니다!`);
            return;
          }
        }
      }
      showToast(`저장 실패: ${error.message || 'AI 서버가 일시적으로 혼잡합니다. 잠시 후 다시 시도해 주세요.'}`);
    } finally {
      setIsAnalyzing(false);
      setAnalyzeProgress('');
    }
  };

  const handleUpdateData = async (updatedItem) => {
    const { error } = await supabase
      .from('general_essays')
      .update({
        question: updatedItem.question,
        parsed_structure: updatedItem.parsedStructure,
        blanks: updatedItem.blanks 
      })
      .eq('id', updatedItem.id);

    if (!error) {
      setGeneralData(prev => prev.map(item => item.id === updatedItem.id ? updatedItem : item));
      showToast('수정된 내용과 빈칸 데이터가 성공적으로 저장되었습니다.');
    } else {
      showToast('수정 저장 중 오류가 발생했습니다.');
    }
  };

  const handleUpdateQuiz = async (updatedQuiz) => {
    const { error } = await supabase
      .from('general_quizzes')
      .update({
        question: updatedQuiz.question,
        options: updatedQuiz.options,
        answer: updatedQuiz.answer,
        explanation: updatedQuiz.explanation
      })
      .eq('id', updatedQuiz.id);

    if (!error) {
      setQuizData(prev => prev.map(item => item.id === updatedQuiz.id ? updatedQuiz : item));
      showToast('문제가 성공적으로 수정되었습니다.');
    } else {
      showToast('수정 저장 중 오류가 발생했습니다.');
    }
  };

  const handleDeleteData = async (id, mode) => {
    if (!window.confirm("정말 이 문제를 삭제하시겠습니까?")) return;

    if (mode === 'essay') {
      const { error } = await supabase.from('general_essays').delete().eq('id', id);
      if (!error) {
        setGeneralData(prev => prev.filter(item => item.id !== id));
        showToast('문제가 삭제되었습니다.');
      }
    } else {
      const { error } = await supabase.from('general_quizzes').delete().eq('id', id);
      if (!error) {
        setQuizData(prev => prev.filter(item => item.id !== id));
        showToast('문제가 삭제되었습니다.');
      }
    }
  };

  const handleBulkDeleteData = async (ids, mode) => {
    if (ids.length === 0) return;
    if (!window.confirm(`선택한 ${ids.length}개의 문제를 정말 삭제하시겠습니까?`)) return;
    
    if (mode === 'essay') {
      const { error } = await supabase.from('general_essays').delete().in('id', ids);
      if (!error) {
        setGeneralData(prev => prev.filter(item => !ids.includes(item.id)));
        showToast(`${ids.length}개의 문제가 삭제되었습니다.`);
      }
    } else {
      const { error } = await supabase.from('general_quizzes').delete().in('id', ids);
      if (!error) {
        setQuizData(prev => prev.filter(item => !ids.includes(item.id)));
        showToast(`${ids.length}개의 문제가 삭제되었습니다.`);
      }
    }
  };

  const handleGeneralFail = async (item) => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user || generalReviewList.some(r => r.id === item.id)) return;

    const reviewRecord = {
      id: `rev_${Date.now()}`,
      user_id: user.id,
      quiz_data: item
    };

    await supabase.from('general_reviews').insert(reviewRecord);
    setGeneralReviewList(prev => [{ reviewId: reviewRecord.id, ...item }, ...prev]); 
    showToast('오답 노트에 추가되었습니다.');
  };

  const handleGeneralSuccess = async (id) => {
    const targetReview = generalReviewList.find(r => r.id === id);
    if (!targetReview) return;

    await supabase.from('general_reviews').delete().eq('id', targetReview.reviewId);
    setGeneralReviewList(prev => prev.filter(item => item.id !== id));
  };

  return (
    <div className="max-w-6xl mx-auto animate-in slide-in-from-right-4 duration-300 relative pb-32">
      
      <div className="flex items-center justify-between bg-white p-1.5 rounded-2xl shadow-sm border border-slate-200 mb-4 gap-2">
        {onBack && (
          <button onClick={onBack} className="flex items-center justify-center p-2 text-slate-500 hover:bg-slate-50 rounded-xl transition-colors shrink-0" title="대시보드로 돌아가기">
            <ArrowLeft size={18} />
          </button>
        )}
        <div className="flex flex-1 bg-slate-100 p-1 rounded-xl">
          <button className="flex-1 py-1.5 text-[11px] sm:text-xs font-bold rounded-lg transition-all bg-white shadow text-emerald-700 pointer-events-none">
            일반 과목
          </button>
          <button onClick={() => onNavigate && onNavigate('learning_biblical')} className="flex-1 py-1.5 text-[11px] sm:text-xs font-bold rounded-lg transition-all text-slate-500 hover:bg-slate-200/50">
            성서 원어
          </button>
        </div>
      </div>

      {toastMsg && (
        <div className="fixed top-8 left-1/2 transform -translate-x-1/2 z-[999] bg-slate-900 text-white px-4 py-2 rounded-full shadow-xl font-bold flex items-center gap-2 animate-in slide-in-from-top-4 fade-in text-xs max-w-[90vw] text-center">
          <CheckCircle size={14} className="text-emerald-400 shrink-0" />
          <span className="truncate">{toastMsg}</span>
        </div>
      )}

      <div className="flex bg-white p-1.5 rounded-2xl shadow-sm border border-slate-200 mb-5 overflow-x-auto no-scrollbar">
         <button onClick={() => setGeneralTab('upload')} className={`flex-1 px-3 py-2.5 text-[11px] sm:text-xs font-black rounded-xl transition-all ${generalTab === 'upload' ? 'bg-emerald-50 text-emerald-700 shadow-sm' : 'text-slate-500 hover:bg-slate-50'}`}>문제/답안 등록</button>
         <button onClick={() => setGeneralTab('study')} className={`flex-1 px-3 py-2.5 text-[11px] sm:text-xs font-black rounded-xl transition-all ${generalTab === 'study' ? 'bg-emerald-50 text-emerald-700 shadow-sm' : 'text-slate-500 hover:bg-slate-50'}`}>
           목록 및 학습 {(generalData.length > 0 || quizData.length > 0) && <span className="ml-1 bg-emerald-500 text-white px-1.5 py-0.5 rounded-full text-[10px]">{generalData.length + quizData.length}</span>}
         </button>
         <button onClick={() => setGeneralTab('review')} className={`flex-1 px-3 py-2.5 text-[11px] sm:text-xs font-black rounded-xl transition-all ${generalTab === 'review' ? 'bg-emerald-50 text-emerald-700 shadow-sm' : 'text-slate-500 hover:bg-slate-50'}`}>
           오답 노트 {generalReviewList.length > 0 && <span className="ml-1 bg-rose-500 text-white px-1.5 py-0.5 rounded-full text-[10px]">{generalReviewList.length}</span>}
         </button>
      </div>

      {generalTab === 'upload' && (
        <GeneralUploadTab 
          onUpload={handleGeneralUpload} 
          onDirectBlankSave={handleDirectBlankSave}
          registeredCourses={registeredCourses} 
        />
      )}
      
      {generalTab === 'study' && (
        isAnalyzing ? (
          <div className="bg-white p-8 md:p-16 rounded-3xl shadow-sm border border-slate-200 flex flex-col items-center justify-center animate-in fade-in duration-300 mt-2">
            <RefreshCw className="animate-spin text-emerald-500 mb-4" size={40} />
            <h3 className="text-sm md:text-base font-extrabold text-slate-800 mb-2">
              {analyzeProgress || 'AI가 문서와 학습 데이터를 분석하고 있습니다'}
            </h3>
            <p className="text-xs md:text-sm text-slate-500 mb-6 text-center leading-relaxed">
              Word·PDF 본문 추출 및 요청하신 시험 양식에 맞추어<br className="hidden md:block"/>자동으로 분류 및 저장을 진행 중입니다.
            </p>
            <div className="w-40 h-1.5 bg-slate-100 rounded-full overflow-hidden">
              <div className="h-full bg-emerald-400 w-1/2 rounded-full animate-[ping_1.5s_cubic-bezier(0,0,0.2,1)_infinite] origin-left"></div>
            </div>
          </div>
        ) : (
          <GeneralStudyTab 
            dataList={generalData} 
            quizList={quizData}
            registeredCourses={registeredCourses} 
            onUpdateData={handleUpdateData}
            onUpdateQuiz={handleUpdateQuiz}
            onDeleteData={handleDeleteData}
            onBulkDelete={handleBulkDeleteData} 
            onFail={handleGeneralFail}
            onSuccess={handleGeneralSuccess}
          />
        )
      )}
      
      {generalTab === 'review' && (
        <GeneralReviewTab 
          reviewList={generalReviewList}
          onFail={handleGeneralFail}
          onSuccess={handleGeneralSuccess}
        />
      )}

      {showTopBtn && (
        <button onClick={scrollToTop} className="fixed bottom-24 right-5 bg-indigo-500 hover:bg-indigo-600 text-white p-3 rounded-full shadow-xl transition-all z-50 animate-in fade-in slide-in-from-bottom-5 hover:-translate-y-1" aria-label="위로 가기">
          <ChevronUp size={24} strokeWidth={3} />
        </button>
      )}
    </div>
  );
}

// 업로드 탭: 서술형 vs 객관식 vs 괄호 빈칸 채우기 + Word(.docx) / PDF(.pdf) + AI 없이 즉시 저장
function GeneralUploadTab({ onUpload, onDirectBlankSave, registeredCourses }) {
  const [isDragging, setIsDragging] = useState(false);
  const [isParsing, setIsParsing] = useState(false);
  const [parsingStatusText, setParsingStatusText] = useState('문서를 읽는 중...');
  
  const [questionType, setQuestionType] = useState('blank');

  const [selectedCourse, setSelectedCourse] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('시험');
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');

  const [fileCourse, setFileCourse] = useState('');
  const [fileCategory, setFileCategory] = useState('시험');

  useEffect(() => {
    if (registeredCourses && registeredCourses.length > 0) {
      if (!selectedCourse) setSelectedCourse(registeredCourses[0]);
      if (!fileCourse) setFileCourse(registeredCourses[0]);
    }
  }, [registeredCourses]);

  const hasTextInput = Boolean((question && question.trim()) || (answer && answer.trim()));

  const handleTextSubmit = () => {
    if (!selectedCourse || !hasTextInput) return;
    setIsParsing(true);
    setTimeout(() => { 
      setIsParsing(false); 
      onUpload({ type: 'text', subject: `${selectedCourse} / ${selectedCategory}`, question, answer, questionType }); 
      setQuestion('');
      setAnswer('');
    }, 100);
  };

  const handleDirectClick = () => {
    if (!selectedCourse || !hasTextInput || !onDirectBlankSave) return;
    onDirectBlankSave({ subject: `${selectedCourse} / ${selectedCategory}`, question, answer });
    setQuestion('');
    setAnswer('');
  };

  const processFile = async (file) => {
    if (!fileCourse) return alert("과목을 선택해주세요.");
    const fileName = file.name.toLowerCase();

    if (fileName.endsWith('.doc') && !fileName.endsWith('.docx')) {
      alert("구형 .doc 형식은 지원되지 않습니다.\nWord에서 '.docx' 또는 '.pdf'로 저장한 후 업로드해 주세요.");
      return;
    }

    setIsParsing(true);
    const subjectFull = `${fileCourse} / ${fileCategory}`;

    try {
      if (fileName.endsWith('.docx') || file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        setParsingStatusText('Word(.docx) 문서 본문을 추출 중...');
        const arrayBuffer = await file.arrayBuffer();
        const extractedText = await extractTextFromDocx(arrayBuffer);
        if (!extractedText || extractedText.trim().length === 0) {
          throw new Error("Word 문서에서 추출된 텍스트가 없습니다.");
        }
        setIsParsing(false);
        onUpload({ type: 'file', subject: subjectFull, fileContent: extractedText, questionType });
        return;
      }

      if (fileName.endsWith('.pdf') || file.type === 'application/pdf' || file.type.startsWith('image/')) {
        setParsingStatusText('PDF 문서를 AI 분석용으로 변환 중...');
        const reader = new FileReader();
        reader.onload = (event) => {
          setIsParsing(false);
          const dataUrl = event.target.result;
          const base64Data = dataUrl.includes(',') ? dataUrl.split(',')[1] : null;
          onUpload({
            type: 'file',
            subject: subjectFull,
            fileContent: '',
            base64: base64Data,
            mimeType: file.type || 'application/pdf',
            questionType
          });
        };
        reader.onerror = () => {
          setIsParsing(false);
          alert('PDF 파일을 읽는 중 오류가 발생했습니다.');
        };
        reader.readAsDataURL(file);
        return;
      }

      setParsingStatusText('텍스트 파일을 읽는 중...');
      const reader = new FileReader();
      reader.onload = (event) => {
        setIsParsing(false);
        onUpload({ type: 'file', subject: subjectFull, fileContent: event.target.result, questionType });
      };
      reader.onerror = () => {
        setIsParsing(false);
        alert('파일을 읽는 중 오류가 발생했습니다.');
      };
      reader.readAsText(file);
    } catch (err) {
      setIsParsing(false);
      alert(err.message || '파일 처리 중 오류가 발생했습니다.');
    }
  };

  const handleFileDrop = (e) => {
    e.preventDefault(); 
    setIsDragging(false);
    const file = e.dataTransfer.files[0];
    if (file) processFile(file);
  };

  const handleFileInputChange = (e) => {
    const file = e.target.files[0];
    if (file) {
      processFile(file);
      e.target.value = '';
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-3 animate-in fade-in duration-300">
      <div className="bg-emerald-900 text-white p-4 rounded-3xl shadow-md">
         <h2 className="text-sm font-bold mb-2 flex items-center gap-1.5"><Brain size={15} className="text-emerald-400" /> 일반 과목 AI 시험·논술 생성기</h2>
         <p className="text-emerald-100 text-xs leading-relaxed max-w-2xl mb-3">
           Word(.docx), PDF(.pdf), 텍스트 자료를 올리고 원하는 시험 유형을 선택하세요. 괄호 <code className="bg-emerald-800 px-1.5 py-0.5 rounded">(정답)</code> 형식은 AI 없이 즉시 저장할 수도 있습니다.
         </p>
         
         <div className="flex flex-wrap bg-emerald-800 p-1 rounded-xl w-fit gap-1">
           <button 
             onClick={() => setQuestionType('blank')} 
             className={`px-3.5 py-2 text-[11px] sm:text-xs font-bold rounded-lg transition-all flex items-center gap-1.5 ${questionType === 'blank' ? 'bg-white text-emerald-900 shadow-sm' : 'text-emerald-100 hover:bg-emerald-700/50'}`}
           >
             <HelpCircle size={13}/> 괄호 빈칸 채우기
           </button>
           <button 
             onClick={() => setQuestionType('essay')} 
             className={`px-3.5 py-2 text-[11px] sm:text-xs font-bold rounded-lg transition-all flex items-center gap-1.5 ${questionType === 'essay' ? 'bg-white text-emerald-900 shadow-sm' : 'text-emerald-100 hover:bg-emerald-700/50'}`}
           >
             <PenTool size={13}/> 서술형·논술형 뼈대 분석
           </button>
           <button 
             onClick={() => setQuestionType('quiz')} 
             className={`px-3.5 py-2 text-[11px] sm:text-xs font-bold rounded-lg transition-all flex items-center gap-1.5 ${questionType === 'quiz' ? 'bg-white text-emerald-900 shadow-sm' : 'text-emerald-100 hover:bg-emerald-700/50'}`}
           >
             <CheckSquare size={13}/> 객관식·단답형 퀴즈
           </button>
         </div>
      </div>
      
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="bg-white p-4 rounded-3xl shadow-sm border border-slate-200 flex flex-col space-y-2">
           <div className="flex items-center gap-1.5"><PenTool className="text-emerald-500" size={13}/><h3 className="text-xs font-bold text-slate-800">텍스트 직접 입력</h3></div>
           
           <div className="grid grid-cols-2 gap-2 mt-1">
             <div>
               <label className="block text-[11px] font-bold text-slate-700 mb-1">과목 선택</label>
               <select className="w-full p-2 text-xs border border-slate-200 rounded-xl outline-none focus:border-emerald-500 bg-white" value={selectedCourse} onChange={e => setSelectedCourse(e.target.value)}>
                 <option value="" disabled>과목을 선택하세요</option>
                 {registeredCourses && registeredCourses.map(c => <option key={c} value={c}>{c}</option>)}
               </select>
             </div>
             <div>
               <label className="block text-[11px] font-bold text-slate-700 mb-1">분류</label>
               <select className="w-full p-2 text-xs border border-slate-200 rounded-xl outline-none focus:border-emerald-500 bg-white" value={selectedCategory} onChange={e => setSelectedCategory(e.target.value)}>
                 <option value="강의/과제">강의/과제</option>
                 <option value="시험">시험</option>
                 <option value="기타">기타</option>
               </select>
             </div>
           </div>

           <div className="mt-1">
             <label className="block text-[11px] font-bold text-slate-700 mb-1">
               {questionType === 'blank' ? '시험 문제 또는 핵심 문장' : questionType === 'essay' ? '문제' : '학습 주제'}
             </label>
             <textarea 
               rows={2} 
               placeholder={
                 questionType === 'blank' 
                   ? "예) 칼빈의 기독교강요는 총 ( 4권 )으로 구성되어 있다." 
                   : questionType === 'essay' 
                     ? "출제될 문제를 입력하세요." 
                     : "퀴즈로 만들 학습 주제를 간단히 입력하세요."
               } 
               className="w-full p-2 text-xs border border-slate-200 rounded-xl outline-none resize-none focus:border-emerald-500" 
               value={question} 
               onChange={e => setQuestion(e.target.value)} 
             />
           </div>
           <div className="flex-1 flex flex-col">
             <label className="block text-[11px] font-bold text-slate-700 mb-1">
               {questionType === 'blank' ? '다수 문항 / 추가 본문 붙여넣기' : questionType === 'essay' ? '모범 답안 (선택)' : '관련 내용 (선택)'}
             </label>
             <textarea 
               rows={4} 
               placeholder={
                 questionType === 'blank'
                   ? "여기에 여러 문제를 한꺼번에 붙여넣으셔도 됩니다."
                   : questionType === 'essay' 
                     ? "비워두시면 AI가 모범답안을 스스로 작성합니다." 
                     : "이 내용을 바탕으로 AI가 객관식/단답형 문제를 만듭니다."
               } 
               className="w-full p-2 text-xs border border-slate-200 rounded-xl outline-none resize-none flex-1 focus:border-emerald-500" 
               value={answer} 
               onChange={e => setAnswer(e.target.value)} 
             />
           </div>

           {questionType === 'blank' && (
             <button 
               type="button"
               onClick={handleDirectClick} 
               disabled={!selectedCourse || !hasTextInput} 
               className="w-full py-2.5 bg-amber-500 hover:bg-amber-600 text-white text-xs font-black rounded-xl transition-transform active:scale-95 disabled:opacity-50 mt-1 flex items-center justify-center gap-1.5 shadow-sm"
             >
               <Zap size={14} /> 괄호 문항 즉시 저장 (AI 없이 바로 등록)
             </button>
           )}

           <button onClick={handleTextSubmit} disabled={isParsing || !selectedCourse || !hasTextInput} className="w-full py-2.5 bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold rounded-xl transition-transform active:scale-95 disabled:opacity-50 mt-1">
              {isParsing ? '준비 중...' : `${questionType === 'blank' ? 'AI 자동 빈칸 생성 시작' : questionType === 'essay' ? '서술형 생성 시작' : '퀴즈 생성 시작'}`}
           </button>
        </div>

        <div className="bg-emerald-50 p-4 rounded-3xl shadow-sm border-2 border-emerald-200 flex flex-col relative">
           <div className="absolute top-0 right-0 bg-emerald-600 text-white text-[10px] font-bold px-2.5 py-1 rounded-bl-xl shadow-sm z-10">WORD · PDF 지원</div>
           <div className="mb-2 flex items-center gap-1.5"><UploadCloud className="text-emerald-600" size={13}/><h3 className="text-xs font-bold text-emerald-900">Word / PDF / 텍스트 파일 업로드</h3></div>
           
           <div className="grid grid-cols-2 gap-2 mb-2">
             <div>
               <label className="block text-[11px] font-bold text-emerald-800 mb-1">과목 선택</label>
               <select className="w-full p-2 text-xs border border-emerald-200 rounded-xl outline-none focus:border-emerald-500 bg-white" value={fileCourse} onChange={e => setFileCourse(e.target.value)}>
                 <option value="" disabled>과목을 선택하세요</option>
                 {registeredCourses && registeredCourses.map(c => <option key={c} value={c}>{c}</option>)}
               </select>
             </div>
             <div>
               <label className="block text-[11px] font-bold text-emerald-800 mb-1">분류</label>
               <select className="w-full p-2 text-xs border border-emerald-200 rounded-xl outline-none focus:border-emerald-500 bg-white" value={fileCategory} onChange={e => setFileCategory(e.target.value)}>
                 <option value="강의/과제">강의/과제</option>
                 <option value="시험">시험</option>
                 <option value="기타">기타</option>
               </select>
             </div>
           </div>
           
           <input 
             type="file" 
             id="file-upload" 
             className="hidden" 
             accept=".pdf,.docx,.txt,.md,.csv,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" 
             onChange={handleFileInputChange} 
           />
           
           <label htmlFor="file-upload" onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }} onDragLeave={(e) => { e.preventDefault(); setIsDragging(false); }} onDrop={handleFileDrop} className={`border-2 border-dashed rounded-3xl flex-1 flex flex-col items-center justify-center p-5 text-center transition-all cursor-pointer ${isDragging ? 'border-emerald-500 bg-emerald-100' : 'border-emerald-300 bg-white/60 hover:bg-white'}`}>
             {isParsing ? (
               <div className="flex flex-col items-center"><RefreshCw className="animate-spin text-emerald-600 mb-1.5" size={26} /><p className="text-emerald-900 font-bold text-xs">{parsingStatusText}</p></div>
             ) : (
               <div>
                 <FileText className="text-emerald-500 mx-auto mb-2" size={32} />
                 <p className="font-bold text-emerald-900 text-xs mb-1">Word(.docx) · PDF(.pdf) · TXT 드래그</p>
                 <p className="text-[10px] text-emerald-700/80 mb-2">시험지나 강의안 파일을 올리면 AI가 자동 추출합니다</p>
                 <span className="text-[11px] text-emerald-700 bg-emerald-100 px-3.5 py-1.5 rounded-full border border-emerald-200 inline-block font-bold">클릭하여 파일 선택</span>
               </div>
             )}
           </label>
        </div>
      </div>
    </div>
  );
}

function GeneralStudyTab({ dataList, quizList, registeredCourses, onUpdateData, onUpdateQuiz, onDeleteData, onBulkDelete, onFail, onSuccess }) {
  const [selectedId, setSelectedId] = useState(null);
  const [drillQueue, setDrillQueue] = useState(null);
  const [studyMode, setStudyMode] = useState('blank');
  const [searchQuery, setSearchQuery] = useState(''); 
  
  const [selectedCourseFilter, setSelectedCourseFilter] = useState('all');
  const [selectedItems, setSelectedItems] = useState(new Set());

  const blankList = quizList.filter(q => q.type === 'blank');
  const standardQuizList = quizList.filter(q => q.type !== 'blank');

  useEffect(() => {
    setSelectedItems(new Set());
    setSearchQuery(''); 
    setSelectedId(null);
    setDrillQueue(null);
  }, [studyMode]);

  if (dataList.length === 0 && quizList.length === 0) return (
    <div className="text-center py-10 animate-in fade-in">
      <UploadCloud size={32} className="mx-auto mb-2 text-slate-300" />
      <div className="text-slate-500 font-bold text-sm">등록된 문제가 없습니다.</div>
    </div>
  );

  const currentList = studyMode === 'essay' ? dataList : studyMode === 'blank' ? blankList : standardQuizList;
  
  const filteredList = currentList.filter(item => {
    const textMatch = (item.subject && item.subject.toLowerCase().includes(searchQuery.toLowerCase())) ||
                      (item.question && item.question.toLowerCase().includes(searchQuery.toLowerCase()));
    const courseMatch = selectedCourseFilter === 'all' || (item.subject && item.subject.startsWith(selectedCourseFilter));
    return textMatch && courseMatch;
  });

  const groupedData = filteredList.reduce((acc, item) => {
    const subj = item.subject || '미분류';
    if (!acc[subj]) acc[subj] = [];
    acc[subj].push(item);
    return acc;
  }, {});

  const toggleItemSelect = (id) => {
    const newSet = new Set(selectedItems);
    newSet.has(id) ? newSet.delete(id) : newSet.add(id);
    setSelectedItems(newSet);
  };

  const toggleSelectAll = () => {
    if (selectedItems.size === filteredList.length) setSelectedItems(new Set());
    else setSelectedItems(new Set(filteredList.map(s => s.id)));
  };

  if (drillQueue && drillQueue.length > 0) {
    return (
      <BlankDetailView 
        queue={drillQueue} 
        initialIndex={0}
        onBack={() => { setDrillQueue(null); setSelectedId(null); }} 
        onUpdateQuiz={onUpdateQuiz}
        onDeleteData={(id) => onDeleteData(id, 'blank')}
        onFail={onFail}
        onSuccess={onSuccess}
      />
    );
  }

  if (selectedId) {
    if (studyMode === 'blank') {
      const idx = filteredList.findIndex(d => d.id === selectedId);
      return (
        <BlankDetailView 
          queue={filteredList} 
          initialIndex={idx >= 0 ? idx : 0}
          onBack={() => setSelectedId(null)} 
          onUpdateQuiz={onUpdateQuiz}
          onDeleteData={(id) => onDeleteData(id, 'blank')}
          onFail={onFail}
          onSuccess={onSuccess}
        />
      );
    } else if (studyMode === 'essay') {
      const data = dataList.find(d => d.id === selectedId);
      return <GeneralStudyDetail data={data} onBack={() => setSelectedId(null)} onUpdateData={onUpdateData} onDeleteData={onDeleteData} />;
    } else {
      const data = standardQuizList.find(d => d.id === selectedId);
      return <QuizDetailView data={data} onBack={() => setSelectedId(null)} onFail={onFail} onSuccess={onSuccess} />;
    }
  }

  return (
    <div className="max-w-4xl mx-auto space-y-3 animate-in fade-in duration-300">
      
      <div className="flex flex-wrap bg-slate-100 p-1 rounded-2xl border border-slate-200 w-full sm:w-fit mx-auto mb-2 gap-1">
         <button onClick={() => setStudyMode('blank')} className={`flex-1 sm:flex-none px-4 py-2 text-xs font-bold rounded-xl transition-all whitespace-nowrap ${studyMode === 'blank' ? 'bg-white shadow text-amber-700' : 'text-slate-500'}`}>
           <HelpCircle size={13} className="inline mr-1"/> 괄호 빈칸 ({blankList.length})
         </button>
         <button onClick={() => setStudyMode('essay')} className={`flex-1 sm:flex-none px-4 py-2 text-xs font-bold rounded-xl transition-all whitespace-nowrap ${studyMode === 'essay' ? 'bg-white shadow text-emerald-700' : 'text-slate-500'}`}>
           <PenTool size={13} className="inline mr-1"/> 서술형/논술형 ({dataList.length})
         </button>
         <button onClick={() => setStudyMode('quiz')} className={`flex-1 sm:flex-none px-4 py-2 text-xs font-bold rounded-xl transition-all whitespace-nowrap ${studyMode === 'quiz' ? 'bg-white shadow text-indigo-700' : 'text-slate-500'}`}>
           <CheckSquare size={13} className="inline mr-1"/> 객관식/단답형 ({standardQuizList.length})
         </button>
      </div>
      
      <div className="flex flex-col sm:flex-row gap-2 mb-4 w-full">
        <select value={selectedCourseFilter} onChange={(e) => setSelectedCourseFilter(e.target.value)} className="bg-white border border-slate-200 focus:border-emerald-500 rounded-2xl px-4 py-3 text-sm font-bold outline-none shadow-sm sm:w-1/3 text-slate-700">
          <option value="all">전체 과목 보기</option>
          {registeredCourses && registeredCourses.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <div className="relative flex-1">
          <input type="text" placeholder="과목명 또는 문제 내용으로 검색..." value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} className="w-full bg-white border border-slate-200 focus:border-emerald-500 rounded-2xl px-10 py-3 text-sm font-bold outline-none shadow-sm transition-colors" />
          <Search size={18} className="absolute left-3.5 top-3.5 text-slate-400" />
          {searchQuery && <button onClick={() => setSearchQuery('')} className="absolute right-3.5 top-3.5 text-slate-400 hover:text-slate-600"><X size={16} /></button>}
        </div>
      </div>

      <div className="flex justify-between items-center bg-white p-3 rounded-2xl shadow-sm border border-slate-200 mb-2">
        <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-slate-600 hover:text-slate-800 transition-colors pl-1">
          <input type="checkbox" checked={filteredList.length > 0 && selectedItems.size === filteredList.length} onChange={toggleSelectAll} className="w-4 h-4 rounded border-slate-300 text-emerald-600" />
          전체 선택
        </label>
        <div className="flex items-center gap-2">
          {studyMode === 'blank' && filteredList.length > 0 && (
            <button onClick={() => setDrillQueue(filteredList)} className="bg-amber-500 hover:bg-amber-600 text-white px-3.5 py-1.5 rounded-lg text-xs font-black flex items-center gap-1 shadow-sm transition-colors">
              <Play size={12} fill="currentColor" /> 전체 연속 훈련 ({filteredList.length})
            </button>
          )}
          {selectedItems.size > 0 && (
            <button onClick={() => { onBulkDelete(Array.from(selectedItems), studyMode); setSelectedItems(new Set()); }} className="bg-rose-50 text-rose-600 hover:bg-rose-100 px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors">
              <Trash2 size={13} /> 선택 삭제 ({selectedItems.size})
            </button>
          )}
        </div>
      </div>

      {Object.keys(groupedData).length === 0 ? (
        <div className="text-center py-10 text-slate-400 font-bold text-sm">등록된 항목이 없습니다.</div>
      ) : (
        Object.entries(groupedData).map(([subjectName, items]) => (
          <div key={subjectName} className="mb-4">
            <div className="flex items-center justify-between">
              <h3 className={`text-xs font-extrabold px-3 py-1.5 rounded-t-xl inline-block border-t border-l border-r ${
                studyMode === 'blank' ? 'text-amber-900 bg-amber-100 border-amber-200' :
                studyMode === 'essay' ? 'text-emerald-800 bg-emerald-100 border-emerald-200' : 
                'text-indigo-800 bg-indigo-100 border-indigo-200'
              }`}>
                📁 {subjectName} <span className="font-normal">({items.length})</span>
              </h3>
              {studyMode === 'blank' && items.length > 1 && (
                <button onClick={() => setDrillQueue(items)} className="text-[11px] font-bold text-amber-700 hover:text-amber-900 px-2.5 py-1 bg-amber-50 rounded-lg border border-amber-200 mb-1 flex items-center gap-1">
                  <Play size={11} fill="currentColor"/> 과목 훈련
                </button>
              )}
            </div>
            <div className={`p-3 rounded-b-2xl rounded-tr-2xl border space-y-2 ${
              studyMode === 'blank' ? 'bg-amber-50/20 border-amber-100' :
              studyMode === 'essay' ? 'bg-emerald-50/20 border-emerald-100' : 
              'bg-indigo-50/20 border-indigo-100'
            }`}>
              {items.map(item => (
                <div key={item.id} className={`bg-white p-3 rounded-xl shadow-sm transition-all group flex items-start justify-between gap-3 border ${
                  selectedItems.has(item.id) ? 'border-amber-400 bg-amber-50/10' : 'border-slate-200 hover:border-slate-400'
                }`}>
                  <div className="flex-1 flex items-start gap-2.5 min-w-0 py-1">
                    <input type="checkbox" checked={selectedItems.has(item.id)} onChange={() => toggleItemSelect(item.id)} className="w-4 h-4 rounded border-slate-300 cursor-pointer mt-0.5 text-emerald-600" />
                    {studyMode === 'blank' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-md shrink-0 mt-0.5 bg-amber-100 text-amber-800">
                        빈칸 {parseBlankTokens(item.question).filter(t => t.type === 'blank').length}개
                      </span>
                    )}
                    {studyMode === 'quiz' && (
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md shrink-0 mt-0.5 ${item.type === 'multiple' ? 'bg-indigo-100 text-indigo-700' : 'bg-amber-100 text-amber-700'}`}>
                        {item.type === 'multiple' ? '객관식' : '단답형'}
                      </span>
                    )}
                    
                    <h4 onClick={() => setSelectedId(item.id)} className="cursor-pointer text-[13px] font-bold text-slate-800 group-hover:text-emerald-700 transition-colors leading-relaxed break-keep whitespace-normal">
                      {studyMode === 'blank' ? formatBlankPreview(item.question) : item.question}
                    </h4>
                  </div>
                  <div className="flex items-center gap-1 shrink-0 mt-0.5">
                    <button onClick={() => setSelectedId(item.id)} className="text-[11px] font-bold text-slate-500 group-hover:text-emerald-700 flex items-center bg-slate-50 group-hover:bg-emerald-50 px-2.5 py-1.5 rounded-lg transition-colors">
                      학습 <ChevronRight size={12} />
                    </button>
                    <button onClick={(e) => { e.stopPropagation(); onDeleteData(item.id, studyMode); }} className="p-1.5 text-gray-300 hover:text-rose-500 hover:bg-rose-50 rounded-lg transition-colors" title="문제 삭제">
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
}

// 괄호 안에 빈칸 채우기 학습 컴포넌트 (빈칸 -> 초성 -> 정답 3단계 인출)
function BlankDetailView({ queue, initialIndex = 0, onBack, onUpdateQuiz, onDeleteData, onFail, onSuccess }) {
  const [currentIdx, setCurrentIdx] = useState(initialIndex);
  const [globalStage, setGlobalStage] = useState(0);
  const [blankStages, setBlankStages] = useState({});
  
  const [isTypingMode, setIsTypingMode] = useState(false);
  const [typedValues, setTypedValues] = useState({});
  const [isChecked, setIsChecked] = useState(false);

  const [isEditing, setIsEditing] = useState(false);
  const [editQuestion, setEditQuestion] = useState('');
  const [editExplanation, setEditExplanation] = useState('');

  const currentItem = queue[currentIdx];

  useEffect(() => {
    setGlobalStage(0);
    setBlankStages({});
    setTypedValues({});
    setIsChecked(false);
    setIsEditing(false);
  }, [currentIdx, currentItem?.id]);

  if (!currentItem) return null;

  const tokens = parseBlankTokens(currentItem.question);
  const blankTokens = tokens.filter(t => t.type === 'blank');

  const applyStageToAll = (stage) => {
    setGlobalStage(stage);
    const nextMap = {};
    blankTokens.forEach(b => { nextMap[b.index] = stage; });
    setBlankStages(nextMap);
  };

  const handleNextGlobalStage = () => {
    const next = (globalStage + 1) % 3;
    applyStageToAll(next);
  };

  const handleToggleSingleBlank = (bIdx) => {
    const curr = blankStages[bIdx] !== undefined ? blankStages[bIdx] : globalStage;
    const next = (curr + 1) % 3;
    setBlankStages(prev => ({ ...prev, [bIdx]: next }));
  };

  const handleCheckTyping = () => {
    setIsChecked(true);
    const allCorrect = blankTokens.every(b => {
      const userVal = (typedValues[b.index] || '').replace(/\s+/g, '').toLowerCase();
      const ansVal = b.answer.replace(/\s+/g, '').toLowerCase();
      return userVal === ansVal;
    });

    if (allCorrect) {
      if (onSuccess) onSuccess(currentItem.id);
    } else {
      if (onFail) onFail(currentItem);
    }
  };

  const handleStartEdit = () => {
    setEditQuestion(currentItem.question);
    setEditExplanation(currentItem.explanation || '');
    setIsEditing(true);
  };

  const handleSaveEdit = async () => {
    if (!editQuestion.trim()) return;
    const updatedTokens = parseBlankTokens(editQuestion).filter(t => t.type === 'blank');
    const updatedAnswers = updatedTokens.map(t => t.answer);
    const updatedItem = {
      ...currentItem,
      question: editQuestion,
      options: updatedAnswers,
      answer: updatedAnswers.join(', '),
      explanation: editExplanation
    };
    if (onUpdateQuiz) await onUpdateQuiz(updatedItem);
    setIsEditing(false);
  };

  const nextStageLabel = globalStage === 0 ? '초성 힌트 보기 (2단계)' : globalStage === 1 ? '정답 확인하기 (3단계)' : '다시 빈칸으로 가리기 (1단계)';

  return (
    <div className="max-w-3xl mx-auto space-y-3 animate-in slide-in-from-bottom-3 duration-300">
      <div className="flex flex-wrap items-center justify-between bg-white p-2.5 rounded-2xl shadow-sm border border-slate-200 gap-2">
        <button onClick={onBack} className="flex items-center gap-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-50 font-bold px-3 py-1.5 rounded-xl transition-colors text-xs">
          <ArrowLeft size={14} /> 목록으로
        </button>

        <div className="flex items-center gap-2">
          {queue.length > 1 && (
            <div className="flex items-center gap-1 bg-slate-100 px-2 py-1 rounded-xl text-xs font-black text-slate-700">
              <button onClick={() => setCurrentIdx(i => Math.max(0, i - 1))} disabled={currentIdx === 0} className="p-1 disabled:opacity-30 hover:text-amber-600">
                <ChevronLeft size={15} />
              </button>
              <span className="px-1.5">{currentIdx + 1} / {queue.length}</span>
              <button onClick={() => setCurrentIdx(i => Math.min(queue.length - 1, i + 1))} disabled={currentIdx === queue.length - 1} className="p-1 disabled:opacity-30 hover:text-amber-600">
                <ChevronRight size={15} />
              </button>
            </div>
          )}

          {onUpdateQuiz && !isEditing && (
            <button onClick={handleStartEdit} className="flex items-center gap-1 text-[11px] font-bold text-slate-600 bg-slate-100 hover:bg-slate-200 px-2.5 py-1.5 rounded-xl">
              <Edit3 size={12} /> 수정
            </button>
          )}
          {onDeleteData && !isEditing && (
            <button onClick={() => { onDeleteData(currentItem.id); onBack(); }} className="flex items-center gap-1 text-[11px] font-bold text-rose-600 bg-rose-50 hover:bg-rose-100 px-2.5 py-1.5 rounded-xl">
              <Trash2 size={12} /> 삭제
            </button>
          )}
        </div>
      </div>

      <div className="bg-white rounded-3xl shadow-sm border border-slate-200 overflow-hidden">
        <div className="bg-amber-50/80 px-5 py-3.5 border-b border-amber-100 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="bg-amber-500 text-white text-[10px] font-black px-2.5 py-1 rounded-lg">괄호 빈칸</span>
            <span className="font-extrabold text-amber-950 text-xs">{currentItem.subject}</span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={() => { setIsTypingMode(!isTypingMode); setIsChecked(false); }}
              className={`text-[11px] font-bold px-3 py-1.5 rounded-xl border transition-colors ${
                isTypingMode ? 'bg-slate-800 text-white border-slate-800' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {isTypingMode ? '터치 단계 모드로 전환' : '직접 입력 모드로 전환'}
            </button>
          </div>
        </div>

        {!isTypingMode && !isEditing && (
          <div className="px-5 pt-4">
            <div className="grid grid-cols-3 gap-1.5 bg-slate-100 p-1.5 rounded-2xl border border-slate-200">
              <button
                onClick={() => applyStageToAll(0)}
                className={`py-2 rounded-xl text-xs font-black transition-all ${
                  globalStage === 0 ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                1. 빈칸 ( &nbsp;&nbsp; )
              </button>
              <button
                onClick={() => applyStageToAll(1)}
                className={`py-2 rounded-xl text-xs font-black transition-all ${
                  globalStage === 1 ? 'bg-amber-500 text-white shadow-sm' : 'text-slate-500 hover:text-amber-700'
                }`}
              >
                2. 초성 ( ㅊㅅ )
              </button>
              <button
                onClick={() => applyStageToAll(2)}
                className={`py-2 rounded-xl text-xs font-black transition-all ${
                  globalStage === 2 ? 'bg-emerald-600 text-white shadow-sm' : 'text-slate-500 hover:text-emerald-700'
                }`}
              >
                3. 정답 ( 정답 )
              </button>
            </div>
          </div>
        )}

        <div className="p-5 sm:p-6">
          {isEditing ? (
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">
                  문제 및 괄호 정답 편집 <span className="text-amber-600 font-medium">(괄호 안에 정답을 넣으세요. 예: (사도성))</span>
                </label>
                <textarea
                  rows={4}
                  value={editQuestion}
                  onChange={(e) => setEditQuestion(e.target.value)}
                  className="w-full p-3.5 text-sm font-bold border-2 border-amber-300 rounded-2xl outline-none focus:border-amber-500 bg-amber-50/20 leading-relaxed"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">해설 편집</label>
                <textarea
                  rows={2}
                  value={editExplanation}
                  onChange={(e) => setEditExplanation(e.target.value)}
                  className="w-full p-3 text-xs border border-slate-200 rounded-xl outline-none focus:border-amber-500"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button onClick={() => setIsEditing(false)} className="px-4 py-2 text-xs font-bold text-slate-500 bg-slate-100 rounded-xl">취소</button>
                <button onClick={handleSaveEdit} className="px-4 py-2 text-xs font-bold text-white bg-amber-500 hover:bg-amber-600 rounded-xl flex items-center gap-1">
                  <Save size={13} /> 저장하기
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="bg-slate-50 p-5 sm:p-6 rounded-2xl border border-slate-200 text-base sm:text-lg font-bold text-slate-900 leading-[2.3] break-keep">
                {tokens.map((token, idx) => {
                  if (token.type === 'text') {
                    return <span key={idx}>{token.text}</span>;
                  }

                  const bIdx = token.index;
                  const stage = blankStages[bIdx] !== undefined ? blankStages[bIdx] : globalStage;

                  if (isTypingMode) {
                    const userVal = typedValues[bIdx] || '';
                    const isRight = userVal.replace(/\s+/g, '').toLowerCase() === token.answer.replace(/\s+/g, '').toLowerCase();
                    return (
                      <span key={idx} className="inline-flex items-center mx-1 align-baseline">
                        <span className="text-slate-400 font-black mr-0.5">(</span>
                        <input
                          type="text"
                          disabled={isChecked}
                          value={userVal}
                          onChange={(e) => setTypedValues(prev => ({ ...prev, [bIdx]: e.target.value }))}
                          placeholder={stage === 1 ? getSmartChoseong(token.answer) : `빈칸 ${bIdx + 1}`}
                          style={{ width: `${Math.max(token.answer.length * 1.35 + 2.5, 5.5)}rem` }}
                          className={`px-2 py-0.5 text-center text-sm sm:text-base font-black border-b-2 outline-none rounded-md transition-colors ${
                            isChecked
                              ? isRight
                                ? 'bg-emerald-100 border-emerald-500 text-emerald-800'
                                : 'bg-rose-100 border-rose-500 text-rose-800'
                              : 'bg-white border-amber-400 focus:border-indigo-600 text-indigo-800'
                          }`}
                        />
                        {isChecked && !isRight && (
                          <span className="ml-1 text-xs font-black text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200">
                            → {token.answer}
                          </span>
                        )}
                        <span className="text-slate-400 font-black ml-0.5">)</span>
                      </span>
                    );
                  }

                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => handleToggleSingleBlank(bIdx)}
                      title="클릭하여 빈칸 → 초성 → 정답 전환"
                      className={`inline-flex items-center justify-center mx-1 px-3 py-0.5 rounded-xl border-2 font-black text-sm sm:text-base transition-all active:scale-95 cursor-pointer align-baseline ${
                        stage === 0
                          ? 'bg-white border-slate-300 text-slate-400 hover:border-amber-400 min-w-[5.5rem]'
                          : stage === 1
                            ? 'bg-amber-100 border-amber-400 text-amber-900 shadow-sm min-w-[5.5rem]'
                            : 'bg-emerald-100 border-emerald-500 text-emerald-900 shadow-sm'
                      }`}
                    >
                      <span className="opacity-50 mr-1">(</span>
                      {stage === 0 && <span className="tracking-widest text-xs font-extrabold text-slate-400">빈칸 {bIdx + 1}</span>}
                      {stage === 1 && <span className="tracking-wider">{getSmartChoseong(token.answer)}</span>}
                      {stage === 2 && <span>{token.answer}</span>}
                      <span className="opacity-50 ml-1">)</span>
                    </button>
                  );
                })}
              </div>

              <p className="text-[11px] text-slate-400 font-bold mt-2.5 px-1">
                * 각 괄호 박스를 직접 클릭하거나 아래 버튼을 눌러 <span className="text-slate-600">빈칸 → 초성 → 정답</span> 순서로 확인하세요.
              </p>

              {currentItem.explanation && (globalStage === 2 || isChecked) && (
                <div className="mt-4 bg-emerald-50/70 p-4 rounded-2xl border border-emerald-200 text-xs animate-in fade-in">
                  <span className="font-black text-emerald-800 block mb-1">💡 핵심 해설</span>
                  <p className="text-slate-700 leading-relaxed font-medium">{currentItem.explanation}</p>
                </div>
              )}

              <div className="mt-5 space-y-2.5">
                {!isTypingMode ? (
                  <button
                    onClick={handleNextGlobalStage}
                    className={`w-full py-3.5 rounded-2xl font-black text-sm shadow-md transition-all active:scale-[0.99] flex items-center justify-center gap-2 ${
                      globalStage === 0
                        ? 'bg-amber-500 hover:bg-amber-600 text-white'
                        : globalStage === 1
                          ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                          : 'bg-slate-800 hover:bg-slate-900 text-white'
                    }`}
                  >
                    <Lightbulb size={16} />
                    {nextStageLabel}
                  </button>
                ) : (
                  <div className="flex gap-2">
                    <button
                      onClick={() => applyStageToAll(globalStage === 1 ? 0 : 1)}
                      className="w-1/3 py-3 bg-amber-100 hover:bg-amber-200 text-amber-900 font-black rounded-2xl text-xs"
                    >
                      초성 힌트 {globalStage === 1 ? '끄기' : '보기'}
                    </button>
                    {!isChecked ? (
                      <button
                        onClick={handleCheckTyping}
                        className="w-2/3 py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-black rounded-2xl text-xs shadow-sm"
                      >
                        정답 채점하기
                      </button>
                    ) : (
                      <button
                        onClick={() => { setIsChecked(false); setTypedValues({}); }}
                        className="w-2/3 py-3 bg-slate-800 hover:bg-slate-900 text-white font-black rounded-2xl text-xs"
                      >
                        다시 풀기
                      </button>
                    )}
                  </div>
                )}

                <div className="flex gap-2 pt-1">
                  {onFail && (
                    <button
                      onClick={() => onFail(currentItem)}
                      className="flex-1 py-2.5 bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold rounded-xl text-xs border border-rose-200 transition-colors"
                    >
                      헷갈림 · 오답 노트 담기
                    </button>
                  )}
                  <button
                    onClick={() => {
                      if (onSuccess) onSuccess(currentItem.id);
                      if (currentIdx < queue.length - 1) setCurrentIdx(currentIdx + 1);
                      else onBack();
                    }}
                    className="flex-1 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold rounded-xl text-xs transition-colors"
                  >
                    {currentIdx < queue.length - 1 ? '암기 완료 · 다음 문제 →' : '학습 완료 · 목록으로'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function QuizDetailView({ data, onBack, onFail, onSuccess }) {
  const [selectedOption, setSelectedOption] = useState(null);
  const [shortAnswerInput, setShortAnswerInput] = useState('');
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [isCorrect, setIsCorrect] = useState(false);
  const [showChoseong, setShowChoseong] = useState(false);

  const handleSubmit = () => {
    let correct = false;
    if (data.type === 'multiple') correct = (selectedOption === data.answer);
    else correct = (shortAnswerInput.replace(/\s+/g, '') === data.answer.replace(/\s+/g, ''));
    
    setIsCorrect(correct);
    setIsSubmitted(true);
    if (correct) { if (onSuccess) onSuccess(data.id); } 
    else { if (onFail) onFail(data); }
  };

  const handleGiveUp = () => {
    setIsCorrect(false);
    setIsSubmitted(true);
    if (data.type === 'short') setShortAnswerInput(data.answer);
    if (onFail) onFail(data);
  };

  return (
    <div className="max-w-2xl mx-auto space-y-3 animate-in slide-in-from-bottom-3 duration-300">
      <button onClick={onBack} className="flex items-center gap-1 text-xs font-bold text-slate-500 hover:text-slate-800 bg-slate-100 px-3 py-1.5 rounded-lg w-fit"><ArrowLeft size={13} /> 목록으로 돌아가기</button>
      <div className="bg-white rounded-3xl shadow-sm border border-slate-200 overflow-hidden mt-2">
        <div className="bg-indigo-50 px-5 py-3 border-b border-indigo-100 flex items-center justify-between">
          <span className="font-bold text-indigo-800 text-xs flex items-center gap-1.5"><Brain size={13} /> {data.subject} - {data.type === 'multiple' ? '객관식' : '단답형'}</span>
        </div>
        <div className="p-5">
          <h3 className="text-xs sm:text-sm font-bold text-slate-900 mb-4 leading-relaxed"><span className="text-indigo-500 mr-1.5">Q.</span>{data.question}</h3>
          {data.type === 'multiple' && (
            <div className="space-y-2 mb-5">
              {data.options.map((opt, i) => {
                let btnClass = "w-full text-left p-3 rounded-2xl border text-xs font-medium transition-all ";
                if (isSubmitted) {
                  if (opt === data.answer) btnClass += "bg-emerald-50 border-emerald-500 text-emerald-800 font-bold";
                  else if (opt === selectedOption) btnClass += "bg-rose-50 border-rose-400 text-rose-800";
                  else btnClass += "bg-slate-50 border-slate-200 text-slate-400";
                } else {
                  btnClass += selectedOption === opt ? "bg-indigo-50 border-indigo-500 text-indigo-900" : "bg-white border-slate-200 hover:border-indigo-300 text-slate-700";
                }
                return <button key={i} disabled={isSubmitted} onClick={() => setSelectedOption(opt)} className={btnClass}><span className="opacity-50 mr-2">{i+1}.</span>{opt}</button>;
              })}
            </div>
          )}
          {data.type === 'short' && (
            <div className="mb-5">
              {!isSubmitted && (
                 <div className="flex justify-end mb-1.5">
                    <button onClick={() => setShowChoseong(!showChoseong)} className={`text-[11px] font-bold px-3 py-1 rounded-lg flex items-center gap-1 ${showChoseong ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-500'}`}>
                      <Lightbulb size={12}/> 초성 힌트 {showChoseong ? '끄기' : '켜기'}
                    </button>
                 </div>
              )}
              <div className="relative">
                {showChoseong && !isSubmitted && (
                  <div className="absolute -top-7 left-0 right-0 flex justify-center">
                    <span className="text-xs font-bold text-amber-600 bg-amber-50 px-3.5 py-1 rounded-full border border-amber-200 tracking-widest">{getChoseong(data.answer)}</span>
                  </div>
                )}
                <input type="text" disabled={isSubmitted} value={shortAnswerInput} onChange={(e) => setShortAnswerInput(e.target.value)} placeholder="정답 입력..." className={`w-full p-3 text-xs font-bold text-center border rounded-2xl outline-none ${isSubmitted && isCorrect ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : isSubmitted && !isCorrect ? 'border-rose-500 bg-rose-50 text-rose-700' : 'border-slate-300 bg-slate-50 focus:bg-white focus:border-indigo-500'}`} />
              </div>
            </div>
          )}
          {!isSubmitted ? (
            <div className="flex gap-2.5">
              <button onClick={handleGiveUp} className="w-1/3 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold rounded-2xl text-xs">모르겠습니다</button>
              <button onClick={handleSubmit} disabled={(data.type === 'multiple' && !selectedOption) || (data.type === 'short' && !shortAnswerInput)} className="w-2/3 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-2xl shadow-sm text-xs disabled:opacity-50">정답 확인</button>
            </div>
          ) : (
            <div className="space-y-3">
              <div className={`p-3 rounded-2xl border text-xs font-bold flex items-center gap-2 ${isCorrect ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-rose-50 border-rose-200 text-rose-700'}`}>
                {isCorrect ? <CheckCircle size={15} /> : <XCircle size={15} />}
                {isCorrect ? '정답입니다!' : `오답입니다. 정답: [${data.answer}]`}
              </div>
              <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-200 text-xs">
                <span className="font-bold text-slate-500 uppercase block mb-1">해설</span>
                <p className="text-slate-700 leading-relaxed mt-1">{data.explanation}</p>
              </div>
              <button onClick={onBack} className="w-full py-2.5 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-2xl text-xs mt-2">목록으로</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function GeneralStudyDetail({ data, onBack, onUpdateData, onDeleteData }) {
  const [step, setStep] = useState(1);
  const [solvedBlanks, setSolvedBlanks] = useState(new Set());
  const [blankInputs, setBlankInputs] = useState({});
  const [showChoseong, setShowChoseong] = useState(false);
  const [typedAnswer, setTypedAnswer] = useState('');
  const [showHints, setShowHints] = useState(false);
  
  const [isEditing, setIsEditing] = useState(false);
  const [editData, setEditData] = useState(null);

  const handleEditStart = () => {
    setEditData({
      question: data.question,
      introContent: data.parsedStructure?.intro?.content || '',
      introKeywords: (data.parsedStructure?.intro?.keywords || []).join(', '),
      bodyContent: data.parsedStructure?.body?.content || '',
      bodyKeywords: (data.parsedStructure?.body?.keywords || []).join(', '),
      conclusionContent: data.parsedStructure?.conclusion?.content || '',
      conclusionKeywords: (data.parsedStructure?.conclusion?.keywords || []).join(', ')
    });
    setIsEditing(true);
  };

  const handleEditSave = () => {
    const introKws = sortKeywordsByText(editData.introKeywords.split(',').map(k => k.trim()).filter(k => k), editData.introContent);
    const bodyKws = sortKeywordsByText(editData.bodyKeywords.split(',').map(k => k.trim()).filter(k => k), editData.bodyContent);
    const concKws = sortKeywordsByText(editData.conclusionKeywords.split(',').map(k => k.trim()).filter(k => k), editData.conclusionContent);

    const updatedData = {
      ...data,
      question: editData.question,
      parsedStructure: {
        intro: { title: '서론', content: editData.introContent, keywords: introKws },
        body: { title: '본론', content: editData.bodyContent, keywords: bodyKws },
        conclusion: { title: '결론', content: editData.conclusionContent, keywords: concKws }
      },
      blanks: {
        intro: generateBlanksLocally(editData.introContent, introKws),
        body: generateBlanksLocally(editData.bodyContent, bodyKws),
        conclusion: generateBlanksLocally(editData.conclusionContent, concKws)
      }
    };
    
    onUpdateData(updatedData);
    setIsEditing(false);
  };

  const handleInputChange = (uniqueKey, val, correctAnswer) => {
    setBlankInputs(prev => ({ ...prev, [uniqueKey]: val }));
    if (val.replace(/\s+/g, '') === correctAnswer.replace(/\s+/g, '')) {
      setSolvedBlanks(prev => new Set(prev).add(uniqueKey));
    }
  };

  const handleTextSelection = (e, sectionKey) => {
    const textarea = e.target;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    
    if (start !== end) {
      const selectedText = textarea.value.substring(start, end).trim();
      if (selectedText) {
        const keywordKey = `${sectionKey}Keywords`;
        const contentKey = `${sectionKey}Content`;
        let currentKeywords = editData[keywordKey].split(',').map(k => k.trim()).filter(k => k);
        if (!currentKeywords.includes(selectedText)) {
          const updatedKeywords = [...currentKeywords, selectedText];
          const sortedKeywords = sortKeywordsByText(updatedKeywords, editData[contentKey]);
          setEditData(prev => ({ ...prev, [keywordKey]: sortedKeywords.join(', ') }));
        }
      }
    }
  };

  const renderStructureBox = (section, sectionKey) => {
    if (isEditing && editData) {
      const contentKey = `${sectionKey}Content`;
      const keywordKey = `${sectionKey}Keywords`;
      const currentText = editData[contentKey];
      const currentKeywords = editData[keywordKey].split(',').map(k => k.trim()).filter(k => k);
      
      return (
         <div className="bg-emerald-50/50 p-4 rounded-2xl border-2 border-emerald-300 shadow-sm mb-3">
             <span className="bg-emerald-100 text-emerald-800 text-[11px] font-extrabold px-2.5 py-0.5 rounded-lg mb-2 inline-block">{section.title}</span>
             <textarea value={currentText} onChange={(e) => setEditData({...editData, [contentKey]: e.target.value})} onMouseUp={(e) => handleTextSelection(e, sectionKey)} onTouchEnd={(e) => handleTextSelection(e, sectionKey)} className="w-full text-xs text-slate-700 mb-3 p-3 border border-emerald-200 focus:border-emerald-500 outline-none rounded-xl bg-white" rows={4} placeholder="본문 내용을 수정하세요. 마우스로 단어를 드래그하여 선택하면 추출 키워드로 자동 등록됩니다." />
             <div className="mb-1 text-[11px] font-bold text-emerald-700 flex items-center gap-1"><Lightbulb size={12}/> 추출 키워드 편집 <span className="text-slate-400 font-medium">(드래그 시 자동 추가)</span></div>
             <input type="text" value={editData[keywordKey]} onChange={(e) => setEditData({...editData, [keywordKey]: e.target.value})} className="w-full bg-white border border-emerald-200 focus:border-emerald-500 outline-none text-xs p-2.5 rounded-xl mb-2" placeholder="쉼표로 구분 (예: 타낙, 구약성서)" />
             {currentKeywords.length > 0 && (
               <div className="flex flex-wrap gap-1 mt-2 p-2 bg-white rounded-xl border border-emerald-100">
                 {currentKeywords.map((kw, i) => {
                   const isFound = currentText.includes(kw);
                   return <span key={i} className={`text-[10px] font-bold px-2 py-1 rounded-md border ${isFound ? 'bg-emerald-100 text-emerald-800 border-emerald-200' : 'bg-rose-50 text-rose-500 border-rose-200 line-through'}`}>{kw} {isFound ? '✓' : '(없음)'}</span>;
                 })}
               </div>
             )}
         </div>
      );
    }
    return (
       <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm mb-3">
           <span className="bg-emerald-100 text-emerald-800 text-[11px] font-extrabold px-2.5 py-0.5 rounded-lg mb-2 inline-block">{section.title}</span>
           <div className="text-[13px] sm:text-sm text-slate-700 mb-4 leading-loose break-keep whitespace-pre-wrap">{highlightText(section.content, section.keywords)}</div>
           <div className="flex flex-wrap gap-1.5 items-center bg-slate-50 p-2 rounded-2xl border border-slate-100">
              <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">추출 키워드:</span>
              {(section.keywords || []).map((kw, i) => <span key={i} className="bg-white border border-slate-200 text-[10px] font-bold px-2 py-0.5 rounded-md shadow-sm text-emerald-700">{kw}</span>)}
           </div>
       </div>
    );
  };

  const handleShowAnswers = () => {
    const allSolved = new Set();
    if (Array.isArray(data.blanks)) {
      data.blanks.forEach((_, i) => allSolved.add(i));
    } else if (data.blanks) {
      ['intro', 'body', 'conclusion'].forEach(sec => {
        if (data.blanks[sec]) data.blanks[sec].forEach((_, i) => allSolved.add(`${sec}_${i}`));
      });
    }
    setSolvedBlanks(allSolved);
  };

  return (
    <div className="max-w-3xl mx-auto space-y-3 animate-in fade-in duration-300">
      <div className="flex justify-between items-center bg-white p-2 rounded-xl shadow-sm border border-slate-200 mb-2">
        <button onClick={onBack} className="flex items-center gap-1.5 text-slate-500 hover:text-slate-800 hover:bg-slate-50 font-bold px-3 py-1.5 rounded-lg transition-colors text-xs"><ArrowLeft size={14} /> 목록</button>
        <div className="flex items-center gap-1">
          {!isEditing ? (
            <>
              <button onClick={handleEditStart} className="flex items-center gap-1 text-[11px] font-bold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 px-3 py-1.5 rounded-lg transition-colors"><PenTool size={12} /> 답안 수정</button>
              <button onClick={() => { onDeleteData(data.id, 'essay'); onBack(); }} className="flex items-center gap-1 text-[11px] font-bold text-rose-600 bg-rose-50 hover:bg-rose-100 px-3 py-1.5 rounded-lg transition-colors"><Trash2 size={12} /> 삭제</button>
            </>
          ) : (
            <button onClick={handleEditSave} className="flex items-center gap-1 text-[11px] font-bold text-white bg-emerald-600 hover:bg-emerald-700 px-4 py-1.5 rounded-lg shadow-sm"><CheckCircle size={12} /> 저장</button>
          )}
        </div>
      </div>

      <div className="bg-slate-800 text-white p-4 rounded-2xl shadow-sm border-l-4 border-l-emerald-500">
        <span className="text-emerald-400 font-bold text-[10px] uppercase mb-1 block">{data.subject}</span>
        {isEditing ? <textarea value={editData.question} onChange={(e) => setEditData({...editData, question: e.target.value})} className="w-full text-[13px] font-bold bg-slate-700 text-white p-2.5 rounded-xl border border-slate-600 focus:border-emerald-500 outline-none" rows={2} /> : <h3 className="text-[13px] sm:text-sm font-bold leading-relaxed">{data.question}</h3>}
      </div>

      <div className="flex bg-slate-100 p-1.5 rounded-2xl border border-slate-200">
        {[{ id: 1, title: '1. 뼈대 구조화' }, { id: 2, title: '2. 빈칸 인출' }, { id: 3, title: '3. 백지 논술' }].map(s => (
          <button key={s.id} onClick={() => setStep(s.id)} className={`flex-1 py-2 rounded-xl text-center transition-colors text-[11px] sm:text-xs font-bold ${step === s.id ? 'bg-white shadow text-emerald-700' : 'text-slate-500 hover:bg-slate-200/50'}`}>{s.title}</button>
        ))}
      </div>

      {step === 1 && (
        <div className="space-y-3 animate-in slide-in-from-bottom-2 bg-slate-50 p-3 sm:p-4 rounded-2xl border border-slate-200">
           {renderStructureBox(data.parsedStructure?.intro || { title: '서론', content: '', keywords: [] }, 'intro')}
           {renderStructureBox(data.parsedStructure?.body || { title: '본론', content: '', keywords: [] }, 'body')}
           {renderStructureBox(data.parsedStructure?.conclusion || { title: '결론', content: '', keywords: [] }, 'conclusion')}
        </div>
      )}

      {step === 2 && (
         <div className="bg-white p-4 rounded-3xl border border-slate-200 shadow-sm animate-in slide-in-from-bottom-2">
            <div className="flex justify-between items-center mb-4 text-xs font-bold text-slate-500">
              <span>빈칸을 타이핑하세요.</span>
              <div className="flex gap-1.5">
                <button onClick={() => setShowChoseong(!showChoseong)} className="px-2.5 py-1.5 bg-amber-50 text-amber-700 rounded-lg text-[10px]">초성 힌트</button>
                <button onClick={handleShowAnswers} className="px-2.5 py-1.5 bg-emerald-50 text-emerald-700 rounded-lg text-[10px]">정답 보기</button>
              </div>
            </div>
            
            <div className="space-y-4">
              {Array.isArray(data.blanks) ? (
                <div className="leading-loose text-[13px] sm:text-sm text-slate-700 font-medium bg-slate-50 p-4 rounded-2xl border">
                  {data.blanks.map((part, i) => {
                    if (!part.isBlank) return <span key={i}>{part.text}</span>;
                    const isSolved = solvedBlanks.has(i);
                    return isSolved ? (
                      <span key={i} className="inline-block mx-1 px-2.5 py-1 rounded-xl bg-emerald-100 text-emerald-800 font-bold text-xs shadow-sm">{part.text}</span>
                    ) : (
                      <div key={i} className="inline-flex flex-col items-center mx-1.5 relative translate-y-1">
                        {showChoseong && <span className="absolute -top-6 text-[10px] font-bold text-amber-600 bg-amber-50 px-2 py-0.5 rounded-md border border-amber-200">{getChoseong(part.text)}</span>}
                        <input type="text" value={blankInputs[i] || ''} onChange={(e) => handleInputChange(i, e.target.value, part.text)} placeholder="입력" className="px-2 py-1 text-center text-xs font-bold border-b-2 border-slate-400 focus:border-emerald-500 bg-white outline-none w-20 sm:w-24 text-indigo-700 rounded-none" />
                      </div>
                    );
                  })}
                </div>
              ) : (
                ['intro', 'body', 'conclusion'].map((secKey) => {
                  if (!data.blanks || !data.blanks[secKey] || data.blanks[secKey].length === 0) return null;
                  const sectionTitle = secKey === 'intro' ? '서론' : secKey === 'body' ? '본론' : '결론';

                  return (
                    <div key={secKey} className="bg-slate-50 p-3 sm:p-4 rounded-2xl border border-slate-200">
                      <span className="bg-emerald-100 text-emerald-800 text-[10px] font-extrabold px-2.5 py-0.5 rounded-lg mb-2 inline-block">{sectionTitle}</span>
                      <div className="leading-loose text-[13px] sm:text-sm text-slate-700 font-medium break-keep">
                        {data.blanks[secKey].map((part, i) => {
                          const uniqueKey = `${secKey}_${i}`;
                          if (!part.isBlank) return <span key={uniqueKey}>{part.text}</span>;
                          const isSolved = solvedBlanks.has(uniqueKey);
                          return isSolved ? (
                            <span key={uniqueKey} className="inline-block mx-1 px-2 py-0.5 rounded-lg bg-emerald-100 text-emerald-800 font-bold text-xs shadow-sm">{part.text}</span>
                          ) : (
                            <div key={uniqueKey} className="inline-flex flex-col items-center mx-1 relative translate-y-1">
                              {showChoseong && <span className="absolute -top-6 text-[10px] font-bold text-amber-600 bg-amber-50 px-2 py-0.5 rounded-md border border-amber-200">{getChoseong(part.text)}</span>}
                              <input type="text" value={blankInputs[uniqueKey] || ''} onChange={(e) => handleInputChange(uniqueKey, e.target.value, part.text)} placeholder="입력" className="px-1 py-0.5 text-center text-[11px] font-bold border-b-2 border-slate-400 focus:border-emerald-500 bg-white outline-none w-16 sm:w-20 text-indigo-700 rounded-none" />
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
         </div>
      )}

      {step === 3 && (
        <div className="bg-white p-4 rounded-3xl border border-slate-200 shadow-sm animate-in slide-in-from-bottom-2">
          <div className="flex justify-between items-center mb-3">
            <span className="text-xs font-bold text-slate-500">백지 논술 작성</span>
            <button onClick={() => setShowHints(!showHints)} className="text-[10px] font-bold px-2.5 py-1 bg-amber-50 text-amber-700 rounded-lg">뼈대 힌트 {showHints ? '끄기' : '켜기'}</button>
          </div>
          {showHints && data.parsedStructure && (
            <div className="mb-3 bg-amber-50/80 p-3 rounded-xl border border-amber-100 text-xs space-y-2">
              {[data.parsedStructure.intro, data.parsedStructure.body, data.parsedStructure.conclusion].map((sec, idx) => {
                 if (!sec) return null;
                 return (
                 <div key={idx} className="flex gap-2 items-start">
                    <span className="text-[10px] font-bold bg-amber-200 text-amber-900 px-2 py-0.5 rounded shrink-0 mt-0.5">{sec.title}</span>
                    <span className="text-[11px] text-amber-800 font-medium leading-relaxed">{(sec.keywords || []).join(', ')}</span>
                 </div>
                 );
              })}
            </div>
          )}
          <textarea value={typedAnswer} onChange={(e) => setTypedAnswer(e.target.value)} placeholder="뼈대 힌트를 참고하여 답안을 작성해보세요." className="w-full min-h-[160px] p-3 border border-slate-200 rounded-xl text-[13px] focus:outline-none focus:border-emerald-500 bg-slate-50 leading-relaxed resize-y" />
        </div>
      )}
    </div>
  );
}

function GeneralReviewTab({ reviewList, onFail, onSuccess }) {
  const [selectedId, setSelectedId] = useState(null);

  if (reviewList.length === 0) {
    return (
      <div className="text-center py-10 animate-in fade-in">
        <CheckCircle size={32} className="mx-auto mb-2 text-emerald-300" />
        <div className="text-slate-500 font-bold text-sm">일반 과목 오답이 없습니다.</div>
      </div>
    );
  }

  if (selectedId) {
    const data = reviewList.find(d => d.id === selectedId);
    if (data?.type === 'blank') {
      return (
        <BlankDetailView 
          queue={[data]} 
          initialIndex={0} 
          onBack={() => setSelectedId(null)} 
          onFail={onFail} 
          onSuccess={onSuccess} 
        />
      );
    }
    return <QuizDetailView data={data} onBack={() => setSelectedId(null)} onFail={onFail} onSuccess={onSuccess} />;
  }

  const groupedData = reviewList.reduce((acc, item) => {
    const subj = item.subject || '미분류';
    if (!acc[subj]) acc[subj] = [];
    acc[subj].push(item);
    return acc;
  }, {});

  return (
    <div className="max-w-4xl mx-auto space-y-3 animate-in fade-in duration-300">
      <div className="bg-rose-50 p-4 rounded-3xl border border-rose-100 mb-4">
        <h2 className="text-sm font-bold text-rose-900 mb-1 flex items-center gap-1.5"><Repeat size={14}/> 과목별 오답 노트</h2>
        <p className="text-rose-700 text-xs">틀린 문제를 맞히거나 암기 완료하면 오답 노트에서 자동 제외됩니다.</p>
      </div>

      {Object.entries(groupedData).map(([subjectName, items]) => (
        <div key={subjectName} className="mb-4">
          <h3 className="text-xs font-extrabold px-3 py-1.5 rounded-t-xl inline-block text-rose-800 bg-rose-100 border border-rose-200">
            📁 {subjectName} ({items.length})
          </h3>
          <div className="p-3 rounded-b-2xl rounded-tr-2xl border space-y-2 bg-rose-50/20 border-rose-100">
            {items.map(item => (
              <div key={item.id} onClick={() => setSelectedId(item.id)} className="bg-white p-3 rounded-xl border border-slate-200 shadow-sm cursor-pointer flex justify-between items-start gap-3 hover:border-rose-400 transition-colors">
                <span className="text-[13px] font-bold text-slate-800 flex-1 leading-relaxed break-keep whitespace-normal">
                  {item.type === 'blank' ? formatBlankPreview(item.question) : item.question}
                </span>
                <span className="text-[11px] font-bold text-rose-600 flex items-center gap-0.5 shrink-0 mt-0.5 bg-rose-50 px-2 py-1 rounded-lg">다시 풀기 <ChevronRight size={12}/></span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}