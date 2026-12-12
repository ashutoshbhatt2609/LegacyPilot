       IDENTIFICATION DIVISION.
       PROGRAM-ID. DATEVAL.
       AUTHOR. RETAIL-BANKING-SYSTEMS.
      *----------------------------------------------------------------*
      * DATEVAL - GREGORIAN DATE VALIDATION                            *
      *   INPUT : YYYYMMDD                                             *
      *   OUTPUT: VALID FLAG (Y/N) AND DAY OF YEAR (1-366)             *
      *   LEAP YEAR: DIVISIBLE BY 4, EXCEPT CENTURIES NOT DIVISIBLE    *
      *              BY 400                                            *
      *----------------------------------------------------------------*
       DATA DIVISION.
       WORKING-STORAGE SECTION.
       01  WS-DAYS-IN-MONTH-TABLE.
           05  FILLER  PIC X(24) VALUE '312831303130313130313031'.
       01  WS-DIM-R REDEFINES WS-DAYS-IN-MONTH-TABLE.
           05  WS-DIM                  PIC 99 OCCURS 12 TIMES.
       01  WS-LEAP-FLAG                PIC X          VALUE 'N'.
           88  WS-IS-LEAP                             VALUE 'Y'.
       01  WS-MAX-DAY                  PIC 99.
       01  WS-I                        PIC 99.
       01  WS-QUOT                     PIC 9(4).
       01  WS-REM4                     PIC 9(4).
       01  WS-REM100                   PIC 9(4).
       01  WS-REM400                   PIC 9(4).
       LINKAGE SECTION.
       01  LS-DATE.
           05  LS-YYYY                 PIC 9(4).
           05  LS-MM                   PIC 99.
           05  LS-DD                   PIC 99.
       01  LS-DATE-RESULT.
           05  LS-VALID-FLAG           PIC X.
               88  LS-DATE-VALID                      VALUE 'Y'.
               88  LS-DATE-INVALID                    VALUE 'N'.
           05  LS-DAY-OF-YEAR          PIC 9(3).
       PROCEDURE DIVISION USING LS-DATE LS-DATE-RESULT.
       0000-MAIN.
           SET LS-DATE-INVALID TO TRUE
           MOVE ZERO TO LS-DAY-OF-YEAR
           IF LS-YYYY < 1600 OR LS-MM < 1 OR LS-MM > 12 OR LS-DD < 1
               GOBACK
           END-IF
           PERFORM 1000-CHECK-LEAP
           MOVE WS-DIM (LS-MM) TO WS-MAX-DAY
           IF LS-MM = 2 AND WS-IS-LEAP
               ADD 1 TO WS-MAX-DAY
           END-IF
           IF LS-DD > WS-MAX-DAY
               GOBACK
           END-IF
           SET LS-DATE-VALID TO TRUE
           PERFORM VARYING WS-I FROM 1 BY 1 UNTIL WS-I >= LS-MM
               ADD WS-DIM (WS-I) TO LS-DAY-OF-YEAR
           END-PERFORM
           IF LS-MM > 2 AND WS-IS-LEAP
               ADD 1 TO LS-DAY-OF-YEAR
           END-IF
           ADD LS-DD TO LS-DAY-OF-YEAR
           GOBACK.
      *
       1000-CHECK-LEAP.
           MOVE 'N' TO WS-LEAP-FLAG
           DIVIDE LS-YYYY BY 4 GIVING WS-QUOT REMAINDER WS-REM4
           DIVIDE LS-YYYY BY 100 GIVING WS-QUOT REMAINDER WS-REM100
           DIVIDE LS-YYYY BY 400 GIVING WS-QUOT REMAINDER WS-REM400
           IF WS-REM4 = 0 AND (WS-REM100 NOT = 0 OR WS-REM400 = 0)
               MOVE 'Y' TO WS-LEAP-FLAG
           END-IF.
