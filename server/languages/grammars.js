// Monarch grammars for the web editor. Regular expressions are given as
// strings so the definitions can be served as JSON.

const COBOL_KEYWORDS = ('ACCEPT ACCESS ADD ADVANCING AFTER ALL ALPHABETIC ALSO ALTER AND ANY ARE AREA ASCENDING ASSIGN AT AUTHOR BEFORE BINARY BLANK BLOCK BY CALL CANCEL CHARACTER CHARACTERS CLOSE COMP COMP-1 COMP-2 COMP-3 COMP-4 COMP-5 COMPUTATIONAL COMPUTATIONAL-3 COMPUTE CONFIGURATION CONTAINS CONTENT CONTINUE CONVERTING COPY CORR CORRESPONDING COUNT DATA DATE-COMPILED DATE-WRITTEN DECLARATIVES DELETE DELIMITED DELIMITER DEPENDING DESCENDING DISPLAY DIVIDE DIVISION DOWN DYNAMIC ELSE END END-ADD END-CALL END-COMPUTE END-DELETE END-DIVIDE END-EVALUATE END-IF END-MULTIPLY END-PERFORM END-READ END-RETURN END-REWRITE END-SEARCH END-START END-STRING END-SUBTRACT END-UNSTRING END-WRITE ENVIRONMENT EQUAL ERROR EVALUATE EXCEPTION EXIT EXTEND EXTERNAL FALSE FD FILE FILE-CONTROL FILLER FIRST FOR FROM FUNCTION GENERATE GIVING GLOBAL GO GOBACK GREATER GROUP HIGH-VALUE HIGH-VALUES I-O I-O-CONTROL IDENTIFICATION IF IN INDEX INDEXED INITIAL INITIALIZE INPUT INPUT-OUTPUT INSPECT INSTALLATION INTO INVALID IS JUST JUSTIFIED KEY LABEL LEADING LEFT LENGTH LESS LINAGE LINE LINES LINKAGE LOCAL-STORAGE LOW-VALUE LOW-VALUES MERGE MODE MOVE MULTIPLY NEGATIVE NEXT NO NOT NUMERIC OBJECT-COMPUTER OCCURS OF OFF OMITTED ON OPEN OPTIONAL OR ORDER ORGANIZATION OTHER OUTPUT OVERFLOW PACKED-DECIMAL PADDING PERFORM PIC PICTURE POINTER POSITIVE PROCEDURE PROCEED PROGRAM PROGRAM-ID QUOTE QUOTES RANDOM READ RECORD RECORDING RECORDS REDEFINES REEL REFERENCE RELATIVE RELEASE REMAINDER REMOVAL RENAMES REPLACE REPLACING RESERVE RETURN RETURNING REWIND REWRITE RIGHT ROUNDED RUN SAME SEARCH SECTION SECURITY SELECT SENTENCE SEPARATE SEQUENCE SEQUENTIAL SET SIGN SIZE SORT SOURCE-COMPUTER SPACE SPACES SPECIAL-NAMES STANDARD START STATUS STOP STRING SUBTRACT SUPPRESS SYNC SYNCHRONIZED TALLYING TEST THAN THEN THROUGH THRU TIME TIMES TO TOP TRAILING TRUE UNTIL UNSTRING UP UPON USAGE USE USING VALUE VALUES VARYING WHEN WITH WORKING-STORAGE WRITE ZERO ZEROES ZEROS').split(' ');

export const cobolGrammar = {
  ignoreCase: true,
  defaultToken: '',
  keywords: COBOL_KEYWORDS,
  tokenizer: {
    root: [
      ['^.{6}[*/].*$', 'comment'],
      ['^[0-9 ]{6}(?=[ D-])', 'comment.sequence'],
      ['\\*>.*$', 'comment'],
      // every group must take part in the match: Monarch reads the length of each one
      ['(PIC|PICTURE)((?:\\s+IS)?)(\\s+)([^\\s.]+(?:\\.[^\\s.]+)*)', ['keyword', 'keyword', '', 'type']],
      ['"([^"]|"")*"', 'string'],
      ["'([^']|'')*'", 'string'],
      ['[xX]"[0-9A-Fa-f]*"', 'string'],
      ["[xX]'[0-9A-Fa-f]*'", 'string'],
      ['[+-]?\\d+(\\.\\d+)?(?![A-Za-z0-9-])', 'number'],
      ['[A-Za-z0-9][A-Za-z0-9-]*', { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
      ['[=<>]+|\\*\\*|[+\\-*/]', 'operator'],
      ['[(),.:]', 'delimiter'],
    ],
  },
};

const FORTRAN_KEYWORDS = ('ALLOCATABLE ALLOCATE ASSIGN BACKSPACE BLOCK BLOCKDATA CALL CASE CHARACTER CLASS CLOSE COMMON COMPLEX CONTAINS CONTINUE CYCLE DATA DEALLOCATE DEFAULT DIMENSION DO DOUBLE DOUBLEPRECISION ELEMENTAL ELSE ELSEIF ELSEWHERE END ENDDO ENDFILE ENDIF ENTRY EQUIVALENCE EXIT EXTERNAL FORMAT FUNCTION GO GOTO IF IMPLICIT IN INOUT INQUIRE INTEGER INTENT INTERFACE INTRINSIC LOGICAL MODULE NAMELIST NONE NULLIFY ONLY OPEN OPERATOR OPTIONAL OUT PARAMETER PAUSE POINTER PRECISION PRINT PRIVATE PROCEDURE PROGRAM PUBLIC PURE READ REAL RECURSIVE RESULT RETURN REWIND SAVE SELECT SEQUENCE STOP SUBROUTINE TARGET THEN TO TYPE USE WHERE WHILE WRITE').split(' ');

export const fortranGrammar = {
  ignoreCase: true,
  defaultToken: '',
  keywords: FORTRAN_KEYWORDS,
  tokenizer: {
    root: [
      ['^[Cc*].*$', 'comment'],
      ['!.*$', 'comment'],
      ['^\\s{0,4}\\d{1,5}(?=\\s)', 'number.label'],
      ['"([^"]|"")*"', 'string'],
      ["'([^']|'')*'", 'string'],
      ['\\.(eq|ne|lt|le|gt|ge|and|or|not|eqv|neqv)\\.', 'operator'],
      ['\\.(true|false)\\.', 'constant'],
      ['(\\d+\\.\\d*|\\.\\d+|\\d+)([edqEDQ][+-]?\\d+)?(_\\w+)?', 'number'],
      ['[A-Za-z][A-Za-z0-9_]*', { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
      ['\\*\\*|//|==|/=|<=|>=|=>|[+\\-*/=<>%]', 'operator'],
      ['[(),:;&]', 'delimiter'],
    ],
  },
};

// Free form (.f90 and later): no column-1 comment rule, only "!" comments.
const FIXED_FORM_ONLY = new Set(['^[Cc*].*$', '^\\s{0,4}\\d{1,5}(?=\\s)']);
export const fortranFreeGrammar = {
  ...fortranGrammar,
  tokenizer: {
    root: [
      ['^\\s*\\d{1,5}(?=\\s+[A-Za-z])', 'number.label'],
      ...fortranGrammar.tokenizer.root.filter((r) => !FIXED_FORM_ONLY.has(r[0])),
    ],
  },
};
